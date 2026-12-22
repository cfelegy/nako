import { z } from "zod";
import { DesktopInput, DesktopReply, DesktopRequest, DesktopStream } from "./workspace.ts";
import { Acknowledged } from "../contracts.ts";

const text = z.string();
const flag = z.boolean();
export const MachinePlatform = z.enum(["macos", "windows"]);
export const MachineState = z.enum(["available", "online", "offline"]);
export const LocalMachine = z.object({ id: text, name: text, platform: MachinePlatform, state: MachineState, terminal: flag });
export const PairMachine = z.strictObject({ key: text, name: text, platform: MachinePlatform }).meta({ sensitive: true });
export const PairedMachine = z.object({ id: text });
export const MachineAction = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("screenshot") }),
  z.object({ kind: z.literal("click"), x: z.int(), y: z.int() }),
  z.object({ kind: z.literal("double_click"), x: z.int(), y: z.int() }),
  z.object({ kind: z.literal("right_click"), x: z.int(), y: z.int() }),
  z.object({ kind: z.literal("move"), x: z.int(), y: z.int() }),
  z.object({ kind: z.literal("scroll"), dy: z.int() }),
  z.object({ kind: z.literal("type"), text }),
  z.object({ kind: z.literal("key"), key: text }),
  z.object({ kind: z.literal("terminal"), command: text }),
]);
export const MachineOutput = z.strictObject({ text: text.optional(), image: text.optional(), width: z.int().optional(), height: z.int().optional() });
export const MachineResult = z.strictObject({ id: text, output: MachineOutput.optional(), error: text.optional() });
export const MachinePoll = z.strictObject({ key: text, challenge: text.optional(), grant: text.optional(), terminal: flag, result: MachineResult.optional() }).meta({ sensitive: true });
export const MachineJob = z.object({ id: text, action: MachineAction });
export const MachineReply = z.object({ removed: flag, sharing: flag, viewer: text.optional(), challenge: text.optional(), job: MachineJob.optional() });
export const MachinePublish = z.strictObject({ key: text, grant: text, viewer: text }).meta({ sensitive: true });
export const MachineControl = z.strictObject({ sequence: z.uint32(), events: DesktopInput.array() });
export const MachineReceipt = z.strictObject({ sequence: z.uint32(), ok: flag });

export const endpoints = {
  "GET /api/machines": { name: "list_machines", response: LocalMachine.array() },
  "POST /api/machines/pair": { name: "pair_machine", body: PairMachine, response: PairedMachine },
  "POST /api/machines/{id}/poll": { name: "poll_machine", body: MachinePoll, response: MachineReply },
  "POST /api/machines/{id}/stop": { name: "stop_machine", response: Acknowledged },
  "POST /api/machines/{id}/forget": { name: "forget_machine", response: Acknowledged },
  "GET /api/machines/{id}/publish": { name: "publish_machine", response: "stream" },
  "POST /api/machines/{id}/view": { name: "view_machine", body: DesktopRequest, response: DesktopReply },
  "POST /api/machines/{id}/video": { name: "machine_video", body: DesktopStream, response: "stream" },
} as const;
