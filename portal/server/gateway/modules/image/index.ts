import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { z } from "zod";
import {
  CODEX_BASE_URL, type Credential, defineModule, defineTool, expandPath, type ModuleActions, openWithRefresh,
  type ProviderAuth, type ProviderFetch, readSse, responsesHeaders, sniffImageType,
} from "../api.ts";

type Reference = { mimeType: string; bytes: Uint8Array };

/** Subscriptions only. `model` is the chat model that calls the image tool; it picks the image model itself. */
const PROVIDERS = {
  "openai-codex": { label: "ChatGPT", model: "gpt-6.3-astra" },
  antigravity: { label: "Antigravity (Nano Banana)", model: "gemini-4-neon-high" },
};
const Provider = z.enum(["openai-codex", "antigravity"]);
type Provider = z.infer<typeof Provider>;

const Settings = z.object({
  providers: z.array(Provider).default([...Provider.options]).meta({ label: "Use first", kind: "list" }),
});

async function viaCodex(f: ProviderFetch, auth: ProviderAuth, model: string, prompt: string, size: string, refs: Reference[], signal: AbortSignal): Promise<Uint8Array> {
  const content = [
    { type: "input_text", text: prompt },
    ...refs.map((r) => ({ type: "input_image", image_url: `data:${r.mimeType};base64,${Buffer.from(r.bytes).toString("base64")}` })),
  ];
  const credentials = { get: () => auth.resolve("openai-codex"), refresh: () => auth.refresh("openai-codex") };
  const res = await openWithRefresh(f, "ChatGPT image generation", `${CODEX_BASE_URL}/responses`, credentials, (cred) => ({
    ...responsesHeaders(cred, true), accept: "text/event-stream",
  }), {
    model, stream: true, store: false, instructions: "", input: [{ role: "user", content }],
    tools: [{ type: "image_generation", size, output_format: "png" }], tool_choice: { type: "image_generation" },
  }, signal);
  for await (const { data } of readSse(res.body)) {
    if (!data.startsWith("{")) continue;
    const event = JSON.parse(data) as {
      type: string; message?: string; item?: { type: string; result?: string }; response?: { error?: { message?: string } };
    };
    if (event.type === "response.failed" || event.type === "error") {
      throw new Error(`ChatGPT image generation failed: ${event.response?.error?.message ?? event.message ?? "unknown error"}`);
    }
    if (event.item?.type === "image_generation_call" && event.item.result) return Buffer.from(event.item.result, "base64");
  }
  throw new Error("ChatGPT returned no image");
}

const AGY_AGENT = "nako-image";
const agyAgent = `---
name: ${AGY_AGENT}
description: Makes one image
mainAgent: true
subagent: false
inheritMcp: false
excludeDefaultComponents: true
tools: [generate_image]
---
# Instructions
Call generate_image exactly once for the request, passing every listed reference image in order, then stop.
`;

/** Antigravity's own image tool, run by an agent that has no other tool. It saves into the conversation's folder. */
async function viaAntigravity(command: string, env: Record<string, string | undefined>, model: string, prompt: string, size: string, refs: Reference[], signal: AbortSignal): Promise<Uint8Array> {
  const cwd = mkdtempSync(join(tmpdir(), "nako-agy-image-"));
  try {
    mkdirSync(join(cwd, ".agents", "agents"), { recursive: true });
    writeFileSync(join(cwd, ".agents", "agents", `${AGY_AGENT}.md`), agyAgent);
    const paths = refs.map((ref, i) => {
      const path = join(cwd, `reference-${i + 1}.${ref.mimeType.split("/")[1]}`);
      writeFileSync(path, ref.bytes);
      return path;
    });
    const request = [prompt, ...(size === "auto" ? [] : [`Size: ${size}`]), ...(paths.length ? [`Reference images:\n${paths.join("\n")}`] : [])].join("\n\n");
    const proc = Bun.spawn([command, "--no-server", "--disable-slash-commands", "--agent", AGY_AGENT, "--model", model, "--output-format", "stream-json", "-p", request], {
      cwd, env, stdin: "ignore", stdout: "pipe", stderr: "ignore", signal,
    });
    let conversation = "";
    let answer = "no answer";
    for await (const line of createInterface({ input: Readable.from(proc.stdout as AsyncIterable<Uint8Array>) })) {
      if (!line.startsWith("{")) continue;
      const event = JSON.parse(line) as {
        event: string; conversation_id?: string; result?: { response?: string; error?: string };
      };
      if (event.event === "init") conversation = event.conversation_id ?? "";
      if (event.event === "result") answer = event.result?.error || event.result?.response?.trim() || answer;
    }
    await proc.exited;
    signal.throwIfAborted();
    const folder = join(env.HOME ?? homedir(), ".gemini", "antigravity-cli", "brain", conversation);
    const image = conversation && existsSync(folder) && readdirSync(folder).find((name) => /\.(png|jpe?g|webp)$/.test(name));
    if (!image) throw new Error(`Antigravity returned no image: ${answer.slice(0, 500)}`);
    return readFileSync(join(folder, image));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

function slug(text: string): string {
  return text.toLowerCase().replaceAll(/[^a-z0-9]+/g, "-").replaceAll(/^-|-$/g, "").slice(0, 40) || "image";
}

type Pick = { provider: Provider; credential: Credential; insteadOf?: Provider };

/** The asked-for provider when it is set up here, otherwise the first in the owner's order that is. */
function pickProvider(auth: ProviderAuth, order: Provider[], wanted?: Provider): Pick | null {
  for (const provider of new Set([...(wanted ? [wanted] : []), ...order, ...Provider.options])) {
    const credential = auth.peek(provider);
    if (credential) return { provider, credential, ...(wanted && provider !== wanted ? { insteadOf: wanted } : {}) };
  }
  return null;
}

export type ImageDeps = { fetch?: ProviderFetch; env?: Record<string, string | undefined> };

function imageTool(ctx: ModuleActions<z.output<typeof Settings>>, { fetch: f = fetch, env = process.env }: ImageDeps) {
  return defineTool({
    name: "image_generate",
    description:
      "Generate an image from a prompt (optionally editing/using reference images) and save it in the images/ directory. Runs on the owner's subscriptions: ChatGPT (openai-codex) or Antigravity (antigravity), which is Nano Banana. Set provider only when one is asked for by name, like \"use Nano Banana\"; otherwise the owner's order decides. Leave model out unless asked for one. Returns the file path.",
    parameters: z.object({
      prompt: z.string().min(1),
      provider: Provider.optional(),
      model: z.string().optional(),
      size: z.string().regex(/^\d+x\d+$|^auto$/).default("1024x1024"),
      reference_images: z.array(z.string()).max(8).default([]),
      output_path: z.string().optional(),
    }),
    execute: async (args, tool) => {
      const auth = await ctx.providerAuth();
      const pick = auth && pickProvider(auth, ctx.settings.providers, args.provider);
      if (!pick) return { error: "No image provider is set up: sign in to ChatGPT or Antigravity" };
      const { provider, credential, insteadOf } = pick;
      // A model named for the provider that was asked for means nothing to another one.
      const model = (insteadOf ? undefined : args.model) ?? PROVIDERS[provider].model;
      const refs: Reference[] = [];
      for (const ref of args.reference_images) {
        const path = expandPath(ref, tool.cwd);
        if (!existsSync(path)) return { error: `Reference image not found: ${path}` };
        const bytes = readFileSync(path);
        refs.push({ bytes, mimeType: sniffImageType(bytes) ?? "image/png" });
      }
      const timeout = AbortSignal.timeout(300_000);
      const signal = tool.signal ? AbortSignal.any([tool.signal, timeout]) : timeout;
      const image = credential.kind === "cli"
        ? await viaAntigravity(credential.command, env, model, args.prompt, args.size, refs, signal)
        : await viaCodex(f, auth, model, args.prompt, args.size, refs, signal);
      const mimeType = sniffImageType(image);
      const out = args.output_path
        ? expandPath(args.output_path, tool.cwd)
        : join(ctx.rootHome, "images", `${new Date().toISOString().replaceAll(/[:.]/g, "-")}-${slug(args.prompt)}.${mimeType === "image/jpeg" ? "jpg" : "png"}`);
      mkdirSync(join(out, ".."), { recursive: true });
      writeFileSync(out, image);
      return {
        path: out, provider, model, bytes: image.length, mime_type: mimeType ?? "application/octet-stream",
        ...(insteadOf ? { note: `${insteadOf} isn't set up here, so ${provider} made this image` } : {}),
      };
    },
  });
}

export function createImage(deps: ImageDeps = {}) {
  return defineModule({
    name: "image",
    title: "Image generation",
    settings: Settings,
    choices: async (ctx) => {
      const auth = await ctx.providerAuth();
      return { providers: Provider.options.filter((id) => auth?.peek(id)).map((id) => ({ id, label: PROVIDERS[id].label })) };
    },
    tools: (ctx) => [imageTool(ctx, deps)],
    start: async () => ({}),
  });
}

export const image = createImage();
