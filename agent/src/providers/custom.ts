import { createHash, randomBytes, randomUUID } from "node:crypto";
import { BadRequestError } from "../errors.ts";
import type { ProviderRegistry } from "./registry.ts";
import { z } from "zod";

export const customSlug = /^custom-[0-9a-f]{20}$/;
const slugSchema = z.string().regex(customSlug);
const providerFields = z.object({
  label: z.string().trim().min(1).max(100),
  base_url: z.string().trim().max(2048).refine(value => {
    const url = URL.parse(value);
    return url && /^https?:\/\//i.test(value) && !url.username && !url.password && !/[?#]/.test(value);
  }).transform(value => new URL(value).href.replace(/\/+$/, "")),
  models: z.array(z.string().trim().min(1).max(512)).max(256).default([]),
  icon: z.string().max(87384).refine(value => {
    if (!value) return true;
    const png = Buffer.from(value, "base64");
    return png.length >= 33 && png.length <= 65536 && png.toString("base64") === value &&
      png.subarray(0, 8).toString("hex") === "89504e470d0a1a0a" && png.readUInt32BE(16) <= 512 && png.readUInt32BE(20) <= 512;
  }).default(""),
});

export const CustomProviderSchema = providerFields.extend({ slug: slugSchema, key_id: z.uuid().optional() });
export type CustomProvider = z.infer<typeof CustomProviderSchema>;
export const CustomProviderInput = providerFields.extend({
  slug: slugSchema.optional(), api_key: z.string().trim().max(8192).regex(/^[\x21-\x7e]*$/).optional(),
});

// Bind the vault entry to the endpoint, even if the config is edited outside Portal.
export function providerSecret(provider: CustomProvider): string {
  const hash = createHash("sha256").update(JSON.stringify([provider.slug, provider.base_url, provider.key_id])).digest("hex");
  return `PROVIDER_${hash.slice(0, 32)}`;
}

export function prepareCustomProvider(body: unknown, registry: ProviderRegistry) {
  const parsed = CustomProviderInput.safeParse(body);
  if (!parsed.success) throw new BadRequestError("Check the provider name, HTTP(S) base URL, API key, model IDs and PNG icon.");
  const { slug, api_key, ...fields } = parsed.data;
  const old = slug ? registry.custom(slug) : undefined;
  if (slug && !old) throw new BadRequestError("Provider not found");
  if (old?.key_id && old.base_url !== fields.base_url && api_key === undefined) {
    throw new BadRequestError("Re-enter or clear the API key when changing the base URL.");
  }
  const next: CustomProvider = {
    ...fields, models: [...new Set(fields.models)], slug: slug ?? `custom-${randomBytes(10).toString("hex")}`,
    key_id: api_key === undefined ? old?.key_id : api_key ? randomUUID() : undefined,
  };
  return { old, next, api_key };
}
