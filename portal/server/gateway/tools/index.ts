import { type PortalToolDeps, createPortalToolsFactory } from "../tools.ts";
import type { BuiltinTools, CoreToolDeps } from "../../../../agent/src/tools/core.ts";

export { ToolRegistry, defineTool, isContentResult, type ContentResult, type RegisteredTool } from "../../../../agent/src/tools/registry.ts";

export { createCoreTools, type BuiltinTools, type CoreToolDeps } from "../../../../agent/src/tools/core.ts";

export type BuiltinToolDeps = CoreToolDeps & PortalToolDeps;

/** The gateway's tools: core tools plus the Portal-provided ones the deps enable. */
export function createBuiltinTools(deps: BuiltinToolDeps): BuiltinTools {
  return createPortalToolsFactory(deps)(deps);
}
