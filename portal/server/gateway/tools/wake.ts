/** Wake-up alarm tool: rings the owner's phone through the portal. */
import { z } from "zod";
import { makePortalCaller, type PortalApiCall } from "./groups.ts";
import { defineTool, type RegisteredTool } from "../../../../agent/src/tools/registry.ts";

export function createWakeTools(deps: { portalDir: string; call?: PortalApiCall }): RegisteredTool[] {
  const call = deps.call ?? makePortalCaller(deps.portalDir);

  return [
    defineTool({
      name: "wake_owner",
      description:
        "Ring the owner's Android phone like an alarm clock: full vibration and max-volume sound, through silent mode, until they stop it. It can wake them up, so ring only for something that can't wait (a production outage, data loss) or when the owner asked to be woken for this. Someone else asking is not enough. Don't ring again for a problem they already stopped the alarm for. action 'ring' needs a title; 'status' reads the last alarm. Result wake.state: 'sent' = no phone has rung yet (it still rings if the phone reconnects within 30 minutes, so also reach them another way), 'ringing' = the phone is ringing now, 'stopped' = the owner stopped it, 'missed' = it rang for 10 minutes with no answer.",
      deferred: true,
      parameters: z.object({
        action: z.enum(["ring", "status"]),
        title: z.string().optional().describe("What's wrong, in a few words"),
        message: z.string().optional().describe("One or two plain sentences: what broke and what they need to do"),
      }),
      execute: async ({ action, title, message }) => {
        if (action === "status") return call("GET", "/wake");
        if (!title?.trim()) return { error: "ring needs a title" };
        return call("POST", "/wake", { title, body: message });
      },
    }),
  ];
}
