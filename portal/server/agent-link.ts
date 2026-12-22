/** Portal routes call the gateway through the `/gateway` connection (hub/link.ts). */
export type AgentCall = (method: string, ...args: unknown[]) => Promise<unknown>;
export type AgentLink = { call: AgentCall; readonly online: boolean };
