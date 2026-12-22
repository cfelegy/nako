import type { z } from "zod";
import type { DesktopInput, SkydiveCommand } from "./desktops/request.ts";
import { desktopManager } from "./desktops/reaper.ts";
import { skydiveControl, type MachineLease } from "./desktops/viewer.ts";
import { hasLocalDive, signalingHelper } from "./modules/index.ts";
import type { NakoRuntime } from "./runtime.ts";
import { ValueError } from "../../protocol/portal-peer.ts";

type Input = z.infer<typeof DesktopInput>;
export type Display = MachineLease["display"];
export type Command = Extract<z.infer<typeof SkydiveCommand>, { kind: "direct" | "call" | "audio" | "cancel_task" }>;
type Control = NonNullable<ReturnType<typeof skydiveControl>>;

export async function machineControl(runtime: NakoRuntime, account: string) {
  if (account !== "default") return;
  const config = await runtime.config.get();
  if (config.modules?.desktops?.enabled && config.modules.skydive?.enabled && hasLocalDive() && signalingHelper()) {
    return skydiveControl(desktopManager(config, runtime.rootHome));
  }
}

// The Portal sends one frame at a time. The response may carry one batch of input;
// never report success to the model until the native app has applied it.
export class MachineDive {
  readonly #controller = new AbortController();
  readonly #lease: MachineLease;
  readonly #first = Promise.withResolvers<void>();
  #latest?: { image: string; at: number };
  #pending?: { events: Input[]; check: () => void; sent: boolean; resolve: () => void; reject: () => void };

  constructor(display: Display, readonly control: Control, scope?: { account: string; id: string }) {
    this.#lease = {
      display, scope, signal: this.#controller.signal,
      capture: async () => {
        if (!this.#latest) await this.#first.promise;
        if (!this.#latest || performance.now() - this.#latest.at > 5000) throw new ValueError("No recent desktop frame");
        return this.#latest.image;
      },
      input: (events, check) => new Promise<void>((resolve, reject) => {
        if (this.#controller.signal.aborted || this.#pending) return reject();
        this.#pending = { events, check, sent: false, resolve, reject };
      }),
    };
  }

  update(command?: Command) {
    const status = this.control(this.#lease, command);
    if (!status?.active) this.stop();
    return status ?? { active: false, message: "Dive stopped." };
  }

  frame(image: string, receipt?: boolean) {
    const pending = this.#pending;
    if (pending?.sent) {
      this.#pending = undefined;
      if (receipt) pending.resolve();
      else {
        // The computer applied nothing more and let go of everything, so the call can go on.
        console.warn("local Dive: input blocked on the shared computer:", pending.events.map(e => e.kind).join(" "));
        pending.reject();
      }
    } else if (receipt !== undefined && !this.#controller.signal.aborted) throw new ValueError("Unexpected Dive receipt");
    if (!this.#controller.signal.aborted) {
      this.#latest = { image, at: performance.now() };
      this.#first.resolve();
      this.#lease.frame?.(Buffer.from(image, "base64"));
    }
    const status = this.update();
    if (!status.active || !this.#pending) return { status };
    // Safety or the frame age may have changed while this batch waited for the publisher.
    try { this.#pending.check(); } catch {
      console.warn("local Dive: pending input was no longer valid");
      this.stop();
      return { status: { active: false, message: "Dive stopped because the pending input was no longer valid." } };
    }
    this.#pending.sent = true;
    return { status, events: this.#pending.events };
  }

  stop() {
    this.#latest = undefined;
    this.#first.resolve();
    this.#controller.abort();
    this.#pending?.reject();
    this.#pending = undefined;
  }
}
