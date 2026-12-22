import { z } from "zod";
import type { SkydiveActivity } from "../api.ts";
import { commandText, isControlLabel } from "./annotations.ts";

const batch = z.object({
  type: z.literal("computer.commands"),
  updates: z.array(z.object({
    op: z.string(), command_id: z.string(), command: z.looseObject({ type: z.string().optional() }).optional(),
  })),
});
const labels = new Map(Object.entries({
  "computer.move": "Move pointer", "computer.click": "Click", "computer.scroll": "Scroll",
  "computer.text": "Type text", "computer.press": "Press key", "computer.hotkey": "Press key", "computer.hold": "Hold key",
  "computer.drag": "Drag", "computer.release": "Release", "computer.ink": "Annotate",
  "pen": "Annotate", "pen2": "Annotate", "pen3": "Annotate", "pen4": "Annotate",
  "pen5": "Annotate", "pen6": "Annotate", "pen7": "Annotate", "eraser": "Erase annotation",
  "annotations.clear": "Clear annotation", "computer.annotations.clear": "Clear annotation", "drawing.clear": "Clear annotation",
  "text1": "Annotate", "computer.text1": "Annotate", "drawing.text1": "Annotate", "computer.confirm.cancel": "Cancel prompt",
  "computer.wait": "Wait", "computer.sleep": "Wait",
}));

export const recentMs = 6000;

function labelFor(command?: Record<string, unknown>): string | null {
  const type = typeof command?.type === "string" ? command.type : "";
  const isInkText = (type === "computer.ink" && command?.tool === "text1")
    || type === "text1" || type === "computer.text1" || type === "drawing.text1";
  if (isInkText && isControlLabel(commandText(command))) return null;
  if (type === "computer.ink" && command?.tool === "eraser") return "Erase annotation";
  return labels.get(type) ?? "Desktop action";
}

// Freefall logs a count per completed batch, not per-action success or timing.
// Keep only names, never command arguments, and drop the queue if we lose sync.
export class DiveActions {
  private readonly seen = new Set<string>();
  private readonly pending: (string | null)[][] = [];
  private recent: { label: string; until: number }[] = [];
  private expires = 0;
  private unsynced = false;

  read(line: string) {
    const now = performance.now();
    if (now > this.expires) {
      this.pending.length = 0;
      this.unsynced = false;
    }
    const result = /^\[ *[\d.]+s\] \[CLIENT -> SKYDIVE\] computer\.command\.results \((\d+) cmds\)$/.exec(line);
    if (result) return this.complete(Number(result[1]));
    const event = /^\[ *[\d.]+s\] \[SKYDIVE -> CLIENT\] computer\.commands: (.+)$/.exec(line);
    if (!event || this.unsynced) return;
    try {
      this.begin(batch.parse(JSON.parse(event[1])).updates);
    } catch {
      // The interactive log truncates JSON at 500 characters.
      this.discard();
    }
  }

  begin(updates: z.infer<typeof batch>["updates"]) {
    this.expires = performance.now() + 30000;
    const commands: (string | null)[] = [];
    for (const update of updates) {
      if (update.op !== "ready" || this.seen.has(update.command_id)) continue;
      this.seen.add(update.command_id);
      if (this.seen.size > 1024) this.seen.delete(this.seen.values().next().value!);
      commands.push(labelFor(update.command));
    }
    if (!commands.length) return;
    if (this.pending.length < 32) this.pending.push(commands);
    else this.discard();
  }

  complete(count: number) {
    if (this.unsynced) {
      this.unsynced = false;
      return;
    }
    const done = this.pending.shift();
    if (done?.length !== count) this.pending.length = 0;
    else {
      const until = performance.now() + recentMs;
      const visible = done.filter((label): label is string => label !== null);
      if (visible.length) {
        this.recent = [...visible.toReversed().map(label => ({ label, until })), ...this.recent].slice(0, 3);
      }
    }
  }

  private discard() {
    // A result for a discarded batch must not retire the next visible action.
    this.pending.length = 0;
    this.unsynced = true;
  }

  rows(): SkydiveActivity[] {
    const now = performance.now();
    const pending = now < this.expires ? this.pending.flat().filter((label): label is string => label !== null) : [];
    return [
      ...pending.map((label, i): SkydiveActivity => ({ label, state: i ? "queued" : "running" })),
      ...this.recent.filter(item => item.until > now).map(({ label }): SkydiveActivity => ({ label, state: "recent" })),
    ];
  }
}
