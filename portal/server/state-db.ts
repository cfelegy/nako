/**
 * Agent state for the portal server, reopened when the active home moves to another database.
 * The agent's state API handles the one-time import from a legacy portal.db.
 */
import { openState, stateForDatabase, stateTarget, type AgentState, type AppDatabase, type OpenStateOptions, type PortalState, type PortalStateOptions, type SessionReads } from "../../agent/src/state.ts";

export type StateHandle = AgentState & { readonly target: string };

export type StateDbPoolOptions = OpenStateOptions;

export class StateDbPool {
  readonly #home: () => string;
  readonly #options: StateDbPoolOptions;
  readonly #owned: boolean;
  #current: StateHandle | null = null;
  #opening: { target: string; promise: Promise<StateHandle> } | null = null;

  constructor(home: string | (() => string), options: StateDbPoolOptions = {}, fixed?: AppDatabase) {
    this.#home = typeof home === "function" ? home : () => home;
    this.#options = options;
    this.#owned = !fixed;
    if (fixed) this.#current = { target: "<injected>", ...stateForDatabase(fixed, options) };
  }

  static forDatabase(appDb: AppDatabase, options: PortalStateOptions = {}): StateDbPool {
    return new StateDbPool("", options, appDb);
  }

  target(): string {
    if (!this.#owned && this.#current) return this.#current.target;
    return stateTarget(this.#home());
  }

  async get(): Promise<StateHandle> {
    if (!this.#owned && this.#current) return this.#current;
    const target = this.target();
    if (this.#current?.target === target) return this.#current;
    if (this.#opening?.target === target) return this.#opening.promise;

    const prev = this.#current;
    const promise = (async () => {
      const handle: StateHandle = { target, ...(await openState(target, this.#options)) };
      this.#current = handle;
      if (prev && prev.target !== target) {
        await prev.close().catch(() => {});
      }
      return handle;
    })().finally(() => {
      if (this.#opening?.target === target) this.#opening = null;
    });

    this.#opening = { target, promise };
    return promise;
  }

  async portalState(): Promise<PortalState> {
    return (await this.get()).portalState;
  }

  async sessions(): Promise<SessionReads> {
    return (await this.get()).sessions;
  }

  async close(): Promise<void> {
    const pending = this.#opening?.promise;
    this.#opening = null;
    if (pending) {
      try {
        await pending;
      } catch {
        // Ignore failed open during shutdown.
      }
    }
    const handle = this.#current;
    this.#current = null;
    if (this.#owned && handle) await handle.close();
  }
}
