import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentCall } from "../agent-link.ts";
import { BadRequestError } from "../errors.ts";
import { portal, portalOrigin } from "../reply.ts";
import { Store } from "../store/store.ts";
import { agentRoutes } from "./agent.ts";

const origin = portalOrigin("https://portal.example.test");

function setup(call: AgentCall) {
  const root = mkdtempSync(join(tmpdir(), "nako-docs-routes-"));
  const store = new Store(join(root, "portal.db"));
  const passkey = new TextEncoder().encode("passkey");
  store.addCredential(passkey, new TextEncoder().encode("key"), 0, "dev");
  const token = store.startLogin(passkey);
  const app = portal(origin, agentRoutes(store, origin, call));

  const req = (path: string, signedIn = true) => {
    const headers = new Headers({ Host: "portal.example.test", Origin: origin.origin });
    if (signedIn) headers.set("Cookie", `__Host-portal=${token}`);
    return app(new Request(`http://127.0.0.1${path}`, { method: "GET", headers }));
  };

  return {
    req,
    cleanup() {
      store.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("docs routes require sign-in", async () => {
  const calls: unknown[][] = [];
  const { req, cleanup } = setup(async (method, ...args) => {
    calls.push([method, ...args]);
    return {};
  });
  try {
    expect((await req("/api/docs", false)).status).toBe(401);
    expect((await req("/api/docs/search?q=refurb", false)).status).toBe(401);
    expect((await req("/api/docs/item?id=doc1", false)).status).toBe(401);
    expect((await req("/api/docs/asset?id=doc1&name=slide-001.png", false)).status).toBe(401);
    expect(calls).toEqual([]);
  } finally {
    cleanup();
  }
});

test("docs routes forward valid requests, validate inputs, and map not-found errors to 404", async () => {
  const summary = { name: "Detail", doc_type: "sheet", folder_path: "", modified_time: "", last_synced_at: "", remotes: [] };
  const calls: unknown[][] = [];
  const { req, cleanup } = setup(async (method, ...args) => {
    calls.push([method, ...args]);
    if (method === "docs_list") return { initialized: true, docs: [], synced_at: null, healthy: true, sync_error: "" };
    if (method === "docs_search") return { query: args[0], results: [] };
    if (method === "docs_read") {
      if (args[0] === "missing") throw new BadRequestError("No cached document with that id");
      return { kind: "text", doc: { ...summary, doc_id: args[0] }, text: "hello" };
    }
    throw new Error(`unexpected call ${method}`);
  });
  try {
    const listRes = await req("/api/docs");
    expect(listRes.status).toBe(200);
    expect(await listRes.json()).toEqual({ initialized: true, docs: [], synced_at: null, healthy: true, sync_error: "" });

    const searchRes = await req("/api/docs/search?q=%20refurb%20&limit=10");
    expect(searchRes.status).toBe(200);
    expect(await searchRes.json()).toEqual({ query: "refurb", results: [] });

    const defaultSearch = await req("/api/docs/search?q=margin");
    expect(defaultSearch.status).toBe(200);

    expect((await req(`/api/docs/search?q=${"a".repeat(501)}`)).status).toBe(400);
    expect((await req("/api/docs/search?q=a&limit=0")).status).toBe(400);
    expect((await req("/api/docs/search?q=a&limit=51")).status).toBe(400);
    expect((await req("/api/docs/search?q=a&limit=abc")).status).toBe(400);

    const itemRes = await req("/api/docs/item?id=gdrive%3Awork%3Asheet1&tab=%20Detail%20");
    expect(itemRes.status).toBe(200);
    expect(await itemRes.json()).toEqual({ kind: "text", doc: { ...summary, doc_id: "gdrive:work:sheet1" }, text: "hello" });

    const noTabRes = await req("/api/docs/item?id=doc1");
    expect(noTabRes.status).toBe(200);

    expect((await req("/api/docs/item")).status).toBe(400);
    expect((await req("/api/docs/item?id=%20%20")).status).toBe(400);
    expect((await req(`/api/docs/item?id=${"x".repeat(501)}`)).status).toBe(400);
    expect((await req(`/api/docs/item?id=doc1&tab=${"t".repeat(201)}`)).status).toBe(400);

    const missingRes = await req("/api/docs/item?id=missing");
    expect(missingRes.status).toBe(404);
    expect(await missingRes.json()).toEqual({ error: "No document with that id" });

    expect(calls).toEqual([
      ["docs_list"],
      ["docs_search", "refurb", 10],
      ["docs_search", "margin", 30],
      ["docs_read", "gdrive:work:sheet1", "Detail"],
      ["docs_read", "doc1", null],
      ["docs_read", "missing", null],
    ]);
  } finally {
    cleanup();
  }
});

test("docs asset route validates inputs, serves inline slide images and downloadable PDFs, and maps missing to 404", async () => {
  const assetRoot = mkdtempSync(join(tmpdir(), "nako-docs-asset-"));
  const pngPath = join(assetRoot, "slide-001.png");
  const pdfPath = join(assetRoot, "deck.pdf");
  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
  writeFileSync(pngPath, pngBytes);
  writeFileSync(pdfPath, "%PDF-1.4\n");

  const { req, cleanup } = setup(async (method, ...args) => {
    if (method !== "docs_asset") throw new Error(`unexpected call ${method}`);
    if (args[0] === "missing") throw new BadRequestError("No cached document asset with that id");
    if (args[1] === "slide-001.png") return { path: pngPath, content_type: "image/png", filename: "slide-001.png" };
    if (args[1] === "deck.pdf") return { path: pdfPath, content_type: "application/pdf", filename: "Board Deck.pdf" };
    throw new BadRequestError("No cached slide asset with that name");
  });
  try {
    expect((await req("/api/docs/asset?id=deck1")).status).toBe(400);
    expect((await req("/api/docs/asset?id=deck1&name=..")).status).toBe(400);
    expect((await req("/api/docs/asset?id=deck1&name=a%2Fb.png")).status).toBe(400);

    const pngRes = await req("/api/docs/asset?id=deck1&name=slide-001.png");
    expect(pngRes.status).toBe(200);
    expect(pngRes.headers.get("Content-Type")).toBe("image/png");
    expect(pngRes.headers.get("Content-Disposition")).toContain("inline");
    expect(new Uint8Array(await pngRes.arrayBuffer())).toEqual(pngBytes);

    const pdfRes = await req("/api/docs/asset?id=deck1&name=deck.pdf&download=1");
    expect(pdfRes.status).toBe(200);
    expect(pdfRes.headers.get("Content-Type")).toBe("application/pdf");
    expect(pdfRes.headers.get("Content-Disposition")).toContain("attachment");
    expect(pdfRes.headers.get("Content-Disposition")).toContain("Board Deck.pdf");

    expect((await req("/api/docs/asset?id=missing&name=slide-001.png")).status).toBe(404);
  } finally {
    cleanup();
    rmSync(assetRoot, { recursive: true, force: true });
  }
});
