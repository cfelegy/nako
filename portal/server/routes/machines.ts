import { z } from "zod";
import { MachineViewer } from "./machine-viewer.ts";
import { DesktopRequest, DesktopStream } from "../contracts/workspace.ts";
import { handshakeRefusal } from "../hub/link.ts";
import { MachinePoll, MachineReply, PairMachine } from "../contracts/machines.ts";
import type { Hub } from "../hub/api.ts";
import { cookies, httpError, json, readBody, requireLogin, type Handler, type Origin } from "../reply.ts";
import { sha256, type Store } from "../store/store.ts";

const presence = z.array(z.object({
  id: z.string(), login: z.string(), grant: z.string().optional(), localDive: z.boolean(), state: z.enum(["online", "available"]), terminal: z.boolean(),
}));
const token = /^[a-f0-9]{64}$/;

export function machineRoutes(store: Store, origin: Origin, hub: Hub): Record<string, Handler> {
  const cookie = origin.scheme === "https" ? "__Host-portal" : "portal";
  const viewers = new Map<string, MachineViewer>();
  const loginOf = (request: Request) => sha256(cookies(request).get(cookie)!);
  const account = (request: Request) => store.account(requireLogin(store, request, cookie)).account_id;
  function current(request: Request, id: string, ticket: string) {
    const viewer = viewers.get(id);
    const profile = account(request);
    if (!viewer || viewer.account !== profile || viewer.login !== loginOf(request) || viewer.ticket !== ticket || !viewer.live()) throw httpError(404);
    return viewer;
  }
  function native(request: Request) {
    if (origin.scheme !== "https" && !["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname)) throw httpError(403);
    if (request.headers.has("Sec-Fetch-Mode") || !request.headers.get("User-Agent")?.startsWith("NakoDesktop/")) throw httpError(403);
  }
  async function states(profile: string) {
    if (!hub.connected) return [];
    const live = presence.parse(await hub.backend("machine_states", profile));
    return live.filter(item => store.machineLoginActive(profile, item.login));
  }

  return {
    "GET /api/machines": async request => {
      const profile = account(request);
      const live = await states(profile);
      if (account(request) !== profile) throw httpError(403);
      return json(store.machines(profile).map(machine => {
        const current = live.find(item => item.id === machine.id);
        return { ...machine, state: current?.state ?? "offline", terminal: current?.state === "available" && current.terminal };
      }));
    },
    "POST /api/machines/pair": async request => {
      native(request);
      const { name, key, platform } = await readBody(request, PairMachine);
      if (!token.test(key) || !name.trim() || name.length > 128 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name)) throw httpError(400);
      const id = store.pairMachine(account(request), key, name.trim(), platform);
      if (!id) throw httpError(410);
      return json({ id });
    },
    "POST /api/machines/{id}/poll": async (request, { id }) => {
      native(request);
      const { key, ...body } = await readBody(request, MachinePoll);
      const profile = account(request);
      const removed = () => json({ removed: true, sharing: false });
      if (!token.test(key) || !store.hasMachine(profile, id, key)) return removed();
      const { challenge, grant, result } = body;
      if ((challenge !== undefined && !token.test(challenge)) || (grant !== undefined && !token.test(grant)) ||
          (result && (result.id.length > 128 || (result.error?.length ?? 0) > 32768 ||
            (result.output?.text?.length ?? 0) > 32768 || (result.output?.image?.length ?? 0) > 3 * 1024 * 1024))) throw httpError(400);
      const login = loginOf(request);
      const active = viewers.get(id);
      if (body.result && (!active?.live() || active.publisher !== login || active.grant !== body.grant)) delete body.result;
      const { lease, ...reply } = MachineReply.extend({ lease: z.string().optional() }).parse(await hub.backend("machine_poll", profile, id, body, login));
      // Never dispatch an action if the login or enrollment ended during the RPC.
      if (account(request) !== profile || !store.hasMachine(profile, id, key)) return removed();
      const viewer = viewers.get(id);
      reply.viewer = viewer?.poll(login, reply.sharing ? grant : undefined);
      if (!reply.viewer || !viewer?.accepts(lease)) delete reply.job;
      return json(reply);
    },
    "POST /api/machines/{id}/stop": async (request, { id }) => {
      const profile = account(request);
      if (!store.hasMachine(profile, id)) throw httpError(404);
      viewers.get(id)?.close();
      await hub.backend("machine_stop", profile, id);
      return json({ ok: true });
    },
    "POST /api/machines/{id}/forget": async (request, { id }) => {
      const profile = account(request);
      if (!store.forgetMachine(profile, id)) throw httpError(404);
      viewers.get(id)?.close();
      if (hub.connected) await hub.backend("machine_forget", profile, id);
      return json({ ok: true });
    },
    "GET /api/machines/{id}/publish": (request, { id }) => {
      native(request);
      if (request.headers.get("Origin") !== origin.origin) throw httpError(403);
      const viewer = viewers.get(id);
      const profile = account(request);
      if (!viewer || viewer.account !== profile || viewer.publisher !== loginOf(request) || !viewer.live()) throw httpError(404);
      return handshakeRefusal(request) ?? viewer.publish();
    },
    "POST /api/machines/{id}/view": async (request, { id }) => {
      const body = await readBody(request, DesktopRequest);
      if (body.action === "open") {
        const profile = account(request);
        if (id !== body.instance || !store.hasMachine(profile, id)) throw httpError(404);
        const state = (await states(profile)).find(item => item.id === id);
        const machine = store.machines(profile).find(item => item.id === id);
        if (!machine || account(request) !== profile) throw httpError(404);
        if (!state?.grant || state.state !== "available") throw httpError(409, "This desktop isn't shared");
        if (viewers.get(id)?.live()) throw httpError(409, "Already viewing this desktop");
        const viewer = new MachineViewer(store, hub, profile, id, machine.platform, loginOf(request), state.login,
          state.grant, state.localDive, () => viewers.delete(id));
        viewers.set(id, viewer);
        return json(viewer.reply());
      }
      const viewer = current(request, id, body.ticket);
      if (body.action === "input") return json(await viewer.input(body));
      if (body.action !== "close") throw httpError(400);
      viewer.close();
      return json({ ticket: body.ticket });
    },
    "POST /api/machines/{id}/video": async (request, { id }) => {
      const { ticket } = await readBody(request, DesktopStream);
      return current(request, id, ticket).stream();
    },
  };
}
