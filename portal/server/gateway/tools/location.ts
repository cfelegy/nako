/** Phone location lookup tool: reads the latest location reported by the Android portal app. */
import { z } from "zod";
import { makePortalCaller, type PortalApiCall } from "./groups.ts";
import { defineTool, type RegisteredTool } from "../../../../agent/src/tools/registry.ts";

export function createLocationTools(deps: { portalDir: string; call?: PortalApiCall }): RegisteredTool[] {
  const call = deps.call ?? makePortalCaller(deps.portalDir);

  return [
    defineTool({
      name: "user_location",
      description: "Get the owner's latest phone location (lat, lon, accuracy in meters, captured_at, age_seconds). By default asks the Android app for a fresh fix over its live connection, falling back to the last cached fix if offline.",
      deferred: true,
      parameters: z.object({
        refresh: z.boolean().optional().describe("Ask the phone for a fresh fix before returning (default true). Set false to read only the last cached fix."),
      }),
      execute: async ({ refresh }) => call("GET", refresh === false ? "/location?refresh=0" : "/location"),
    }),
  ];
}
