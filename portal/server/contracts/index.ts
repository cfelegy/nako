import { z } from "zod";
import * as common from "../contracts.ts";
import * as chat from "./chat.ts";
import * as devices from "./devices.ts";
import * as identity from "./identity.ts";
import * as machines from "./machines.ts";
import * as models from "./models.ts";
import * as operations from "./operations.ts";
import * as providers from "./providers.ts";
import * as settings from "./settings.ts";
import * as threads from "./threads.ts";
import * as voice from "./voice.ts";
import * as workspace from "./workspace.ts";

export type Endpoint = {
  name: string;
  variants?: Record<string, { name: string; response: z.ZodType }>;
  query?: z.ZodObject;
  body?: z.ZodType | "wav" | { multipart: z.ZodObject; file: string };
  response: z.ZodType | "binary" | "html" | "stream" | "redirect";
};

export const schemas = new Map<string, z.ZodType>();
export const routes = new Map<string, Endpoint>();
const operationNames = new Set<string>();

function register({ endpoints, ...types }: { endpoints: Record<string, Endpoint> }) {
  for (const [key, endpoint] of Object.entries(endpoints)) {
    if (routes.has(key) || operationNames.has(endpoint.name)) throw Error(`Duplicate endpoint: ${key} (${endpoint.name})`);
    operationNames.add(endpoint.name);
    routes.set(key, endpoint);
  }
  for (const [name, schema] of Object.entries(types)) {
    if (!(schema instanceof z.ZodType) || schemas.has(name)) throw Error(`Invalid or duplicate schema: ${name}`);
    schemas.set(name, schema);
  }
}

register({ ...common, endpoints: {} });
register(chat);
register(devices);
register(identity);
register(machines);
register(models);
register(operations);
register(providers);
register(settings);
register(threads);
register(voice);
register(workspace);

export const socket = { path: "/ws", send: common.Watch, receive: common.Frame } as const;

export function checkRoutes(handlers: Record<string, unknown>) {
  const missing = new Set([...routes.keys(), `GET ${socket.path}`, "GET /{path:.*}"]);
  for (const key of Object.keys(handlers)) {
    if (!missing.delete(key)) throw Error(`No Portal contract for ${key}`);
  }
  if (missing.size) throw Error(`No Portal handler for ${[...missing].join(", ")}`);
}
