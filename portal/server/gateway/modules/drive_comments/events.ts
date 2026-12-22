import { z } from "zod";
import { type DriveFileMeta, FOLDER_MIME, HttpStatusError, type ModuleContext, type ModuleStore, RealGoogleBackend } from "../api.ts";
import { checkFiles, type CommentBackend, type CommentSource, WatchedFiles } from "./watch.ts";

const TYPES = ["google.workspace.drive.comment.v3.created", "google.workspace.drive.reply.v3.created"];
const FILE = "//drive.googleapis.com/files/";
const DRIVE = "//drive.googleapis.com/drives/";
const DAY = 86_400_000;
type Client = Pick<RealGoogleBackend, "eventRequest">;
const Subscription = z.object({
  name: z.string().regex(/^subscriptions\/[\w-]+$/),
  targetResource: z.string(),
  notificationEndpoint: z.object({ pubsubTopic: z.string() }),
  eventTypes: z.array(z.string()),
  driveOptions: z.object({ includeDescendants: z.boolean().optional() }).optional(),
  expireTime: z.iso.datetime(),
  state: z.string(),
});
type Subscription = z.infer<typeof Subscription>;
const Page = z.object({ subscriptions: z.array(z.unknown()).optional(), nextPageToken: z.string().optional() });
const OperationName = z.string().regex(/^operations\/[\w-]+$/);
const Operation = z.object({
  name: OperationName.optional(), done: z.boolean().optional(), response: z.unknown().optional(),
  error: z.object({ message: z.string() }).optional(),
});
const Watch = z.object({
  subscription: Subscription.optional(),
  pending: z.object({ name: OperationName, deleting: z.boolean() }).optional(),
  retryAt: z.number().optional(),
});
type Watch = z.infer<typeof Watch>;
type Delivery = { ackId: string; message: { attributes?: Record<string, string>; data?: string } };

/** Workspace Events rejects the My Drive root itself. Its immediate children cover
 * loose files and entire folder trees; the root ID still identifies the account. */
async function discover(drive: CommentBackend) {
  const [root, children, drives, shared] = await Promise.allSettled([
    drive.getFileMeta("root"), drive.listFolderChildren("root"), drive.sharedDriveIds(), drive.sharedWithMe(),
  ]);
  const targets = new Map<string, boolean>();
  if (children.status === "fulfilled") {
    for (const file of children.value) targets.set(FILE + file.id, file.mimeType === FOLDER_MIME);
  }
  if (drives.status === "fulfilled") for (const id of drives.value) targets.set(DRIVE + id, true);
  if (shared.status === "fulfilled") {
    for (const file of shared.value) {
      if (file.driveId && targets.has(DRIVE + file.driveId)) continue;
      targets.set(FILE + file.id, file.mimeType === FOLDER_MIME);
    }
  }
  const failure = [root, children, drives, shared].find((result) => result.status === "rejected");
  return { targets, root: root.status === "fulfilled" ? root.value.id : undefined, failure };
}

function queueFor(topic: string) {
  return topic.replace("/topics/", "/subscriptions/");
}

function owned(value: unknown, topic: string) {
  const sub = Subscription.safeParse(value).data;
  if (sub?.notificationEndpoint.pubsubTopic === topic && (sub.targetResource.startsWith(FILE) || sub.targetResource.startsWith(DRIVE))
    && sub.eventTypes.length === TYPES.length && TYPES.every((type) => sub.eventTypes.includes(type))) return sub;
}

async function subscriptions(client: Client, topic: string, signal: AbortSignal) {
  const query = new URLSearchParams({ filter: `event_types:"${TYPES[0]}"` });
  const current: Subscription[] = [];
  for (;;) {
    const page = Page.parse(await client.eventRequest("workspaceevents", `subscriptions?${query}`, signal));
    for (const value of page.subscriptions ?? []) {
      const sub = owned(value, topic);
      if (sub) current.push(sub);
    }
    if (!page.nextPageToken) return current;
    query.set("pageToken", page.nextPageToken);
  }
}

async function watchStore(store: ModuleStore, topic: string, root?: string) {
  const accountKey = `root:${topic}`;
  const previousRoot = z.string().nullable().parse(await store.get(accountKey));
  const prefix = `watch:${topic}:${root ?? previousRoot ?? ""}:`;
  if (root && !previousRoot) {
    // The first discovery might have created explicit watches while root was unavailable.
    const initial = `watch:${topic}::`;
    for (const { key, value } of await store.list(initial)) {
      await store.set(prefix + key.slice(initial.length), value);
      await store.delete(key);
    }
  }
  if (root && root !== previousRoot) await store.set(accountKey, root);
  const watches = new Map<string, Watch>();
  for (const { key, value } of await store.list(prefix)) {
    const target = key.slice(prefix.length);
    const watch = Watch.parse(value);
    if (watch.subscription && owned(watch.subscription, topic)?.targetResource !== target) continue;
    watches.set(target, watch);
  }
  async function save(target: string, watch?: Watch) {
    if (!watch) {
      watches.delete(target);
      await store.delete(prefix + target);
    } else if (JSON.stringify(watches.get(target)) !== JSON.stringify(watch)) {
      watches.set(target, watch);
      await store.set(prefix + target, watch);
    }
  }
  return { watches, save };
}

/** Google can omit active subscriptions even on the last page. Remember each confirmed
 * result independently, including when a sibling write fails or the gateway restarts. */
async function loadWatches(client: Client, topic: string, signal: AbortSignal, store: ModuleStore, root: string | undefined, throttle?: () => void) {
  const { watches, save } = await watchStore(store, topic, root);
  let more = false;
  async function remember(sub: Subscription) {
    const target = sub.targetResource;
    if (!watches.get(target)?.pending) await save(target, { subscription: sub });
  }
  async function finish(target: string, deleting: boolean, value: unknown) {
    const op = Operation.parse(value);
    if (op.error) {
      const sub = watches.get(target)?.subscription;
      await save(target, sub ? { subscription: sub } : undefined);
      throw new Error(op.error.message);
    }
    if (!op.done) {
      const pending = { name: OperationName.parse(op.name), deleting };
      await save(target, { subscription: watches.get(target)?.subscription, pending });
      more = true;
    } else if (deleting) await save(target);
    else {
      const sub = owned(op.response, topic);
      if (sub?.targetResource !== target) throw new Error("Google didn't confirm the Drive subscription");
      await save(target, { subscription: sub });
    }
  }
  // A list outage should delay new creates, not renewals by known name.
  const [list] = await Promise.allSettled([subscriptions(client, topic, signal)]);
  if (list.status === "fulfilled") {
    for (const sub of list.value) await remember(sub);
  }

  // A notification can recover an older watch whose name was never saved. Only trust
  // Google's authenticated GET, not the message or a duplicate-create error.
  const reads: (() => Promise<void>)[] = [];
  function read(task: () => Promise<void>) {
    if (reads.length >= 20) more = true;
    else reads.push(task);
  }
  for (const [target, { pending, subscription }] of watches) {
    if (!pending) continue;
    read(async () => {
      try {
        const op = await client.eventRequest("workspaceevents", pending.name, signal);
        await finish(target, pending.deleting, op);
      } catch (error) {
        if (error instanceof HttpStatusError && (error.status === 404 || error.status === 403)) {
          await save(target, subscription ? { subscription } : undefined);
        }
        throw error;
      }
    });
  }
  const queue = queueFor(topic);
  for (const { key, value } of await store.list(`source:${queue}:`)) {
    read(async () => {
      const name = Subscription.shape.name.parse(value);
      try {
        const sub = owned(await client.eventRequest("workspaceevents", name, signal), topic);
        if (sub?.name === name) await remember(sub);
      } catch (error) {
        if (!(error instanceof HttpStatusError && (error.status === 403 || error.status === 404))) throw error;
      }
      await store.delete(key);
    });
  }
  if (reads.length) throttle?.();
  const readFailure = (await Promise.allSettled(reads.map((task) => task()))).find((result) => result.status === "rejected");
  for (const [target, { subscription: sub, pending, retryAt }] of watches) {
    if (pending || (retryAt && retryAt > Date.now())) continue;
    if (!sub || sub.state === "DELETED" || Date.parse(sub.expireTime) <= Date.now()) await save(target);
  }

  async function change(target: string, method: string, path: string, body?: unknown) {
    try {
      const op = await client.eventRequest("workspaceevents", path, signal, method, body);
      await finish(target, method === "DELETE", op);
    } catch (error) {
      if (error instanceof HttpStatusError && path === "subscriptions" && error.status === 409) {
        // A conflict proves neither ownership nor expiry. Give event delivery a chance
        // to identify the watch before trying again.
        await save(target, { retryAt: Date.now() + DAY / 4 });
      } else if (error instanceof HttpStatusError && path !== "subscriptions" && error.status === 404) {
        await save(target);
        more = true;
      } else {
        throw error;
      }
    }
  }
  return { watches, change, list, readFailure, more: () => more };
}

export async function syncSubscriptions(client: CommentBackend, topic: string, files: string[], signal: AbortSignal, store: ModuleStore, state?: {
  retries: Map<string, number>; discovery: Awaited<ReturnType<typeof discover>>; throttle: () => void;
}) {
  const { targets, failure, root } = state?.discovery ?? await discover(client);
  const retries = state?.retries ?? new Map<string, number>();
  const desired = new Map(files.map((id) => [FILE + id, false]));
  for (const [target, recursive] of targets) desired.set(target, recursive);
  const current = await loadWatches(client, topic, signal, store, root, state?.throttle);
  let more = false;
  // At most twenty writes per 15s pass (Google allows 100/user/minute). A bad target must
  // leave room for the next batch, even if every write in this one fails.
  const changes: Promise<void>[] = [];
  function schedule(target: string, method: string, path: string, body?: unknown) {
    if ((retries.get(target) ?? 0) > Date.now()) return;
    if (changes.length >= 20) {
      more = true;
      return;
    }
    if (!changes.length) state?.throttle();
    changes.push(current.change(target, method, path, body).catch((error) => {
      retries.set(target, Date.now() + 15 * 60_000);
      throw error;
    }));
  }
  function maintain(target: string, { subscription: sub, pending }: Watch) {
    const recursive = desired.get(target);
    desired.delete(target);
    if (!sub || pending) return;
    if (recursive && !sub.driveOptions?.includeDescendants && !failure) {
      // Descendant coverage is immutable. Recreate on the next pass after deletion.
      schedule(target, "DELETE", sub.name);
      more = true;
    } else if (recursive === undefined) {
      if (!failure) schedule(target, "DELETE", sub.name);
    } else if (sub.state === "SUSPENDED") schedule(target, "POST", `${sub.name}:reactivate`, {});
    else if (Date.parse(sub.expireTime) < Date.now() + DAY) schedule(target, "PATCH", `${sub.name}?updateMask=ttl`, { ttl: "0s" });
  }
  for (const [target, watch] of current.watches) maintain(target, watch);
  if (current.list.status === "fulfilled") {
    for (const [targetResource, recursive] of desired) {
      schedule(targetResource, "POST", "subscriptions", {
        targetResource, eventTypes: TYPES, notificationEndpoint: { pubsubTopic: topic }, payloadOptions: { includeResource: false },
        ...(recursive ? { driveOptions: { includeDescendants: true } } : {}),
      });
    }
  }
  const failed = (await Promise.allSettled(changes)).find((result) => result.status === "rejected");
  if (failed) throw failed.reason;
  if (current.list.status === "rejected") throw current.list.reason;
  if (current.readFailure) throw current.readFailure.reason;
  if (failure) throw failure.reason;
  return more || current.more();
}

function fileId({ message }: Delivery): string | undefined {
  const type = message.attributes?.["ce-type"];
  if (!type || !TYPES.includes(type) || !message.data) return;
  try {
    const data = JSON.parse(Buffer.from(message.data, "base64").toString("utf8"));
    const item = type === TYPES[0] ? data.comment : data.reply;
    const id = item?.file_id ?? item?.fileId;
    return typeof id === "string" && /^[\w-]+$/.test(id) ? id : undefined;
  } catch {
    return;
  }
}

/** The queue is a wake-up only. Only Drive can supply text, authors and the thread's current state. */
export async function receive(ctx: ModuleContext, source: CommentSource, client: Client, queue: string, signal: AbortSignal) {
  const batch = await client.eventRequest<{ receivedMessages?: Delivery[] }>("pubsub", `${queue}:pull`, signal, "POST", { maxMessages: 50 });
  const messages = batch.receivedMessages ?? [];
  if (!messages.length || signal.aborted) return;
  const groups = new Map<string | undefined, string[]>();
  for (const message of messages) {
    const sourceName = message.message.attributes?.["ce-source"];
    const name = typeof sourceName === "string" && sourceName.match(/^\/\/workspaceevents\.googleapis\.com\/(subscriptions\/[\w-]+)$/)?.[1];
    if (name) await ctx.store.set(`source:${queue}:${name}`, name);
    const id = fileId(message);
    const group = groups.get(id) ?? [];
    group.push(message.ackId);
    groups.set(id, group);
  }
  const ackIds: string[] = [];
  let failure: unknown;
  for (const [id, group] of groups) {
    signal.throwIfAborted();
    try {
      if (id) await checkFiles(ctx, source, id);
      ackIds.push(...group);
    } catch (error) {
      failure = error;
    }
  }
  if (ackIds.length) await client.eventRequest("pubsub", `${queue}:acknowledge`, signal, "POST", { ackIds });
  if (failure) throw failure;
}

/** A dedicated topic and same-named pull subscription. */
export function listen(ctx: ModuleContext, source: CommentSource, topic: string) {
  const queue = queueFor(topic);
  const subscriber = new RealGoogleBackend(ctx.rootHome, "drive-events");
  const stop = new AbortController();
  const deadline = () => AbortSignal.any([stop.signal, AbortSignal.timeout(120_000)]);
  let retryAt = 0;
  let nextSync = 0;
  let discovery: Awaited<ReturnType<typeof discover>> | undefined;
  let requested = false;
  let busy = false;
  let writesAfter = 0;
  const added = new Map<string, DriveFileMeta>();
  let refreshAt = 0;
  let previous = "";
  const retries = new Map<string, number>();
  async function sync() {
    if (busy || stop.signal.aborted) return;
    if (Date.now() < writesAfter) {
      if (requested) schedule();
      return;
    }
    busy = true;
    try {
      await reconcile();
    } catch (error) {
      writesAfter = Date.now() + 15_000;
      nextSync = 0;
      throw error;
    } finally {
      busy = false;
      if (requested && !stop.signal.aborted) schedule();
    }
  }
  function needsWatch(file: DriveFileMeta) {
    return file.sharedWithMeTime || (discovery?.root && file.parents?.includes(discovery.root));
  }
  async function reconcile() {
    const files = (await new WatchedFiles(ctx).list()).map(({ id }) => id);
    const key = JSON.stringify(files);
    if (!requested && key === previous && Date.now() < nextSync) return;
    const drive = source(ctx.rootHome);
    if (!drive) throw new Error("No Drive sign-in for event subscriptions");
    for (const [id, until] of retries) if (until <= Date.now()) retries.delete(id);
    requested = false;
    if (!discovery || Date.now() >= refreshAt) {
      refreshAt = Date.now() + 15 * 60_000;
      discovery = await discover(drive);
      if (discovery.failure) refreshAt = Date.now() + 60_000;
    }
    for (const file of added.values()) {
      if (!needsWatch(file)) continue;
      if (!file.driveId || !discovery.targets.has(DRIVE + file.driveId)) discovery.targets.set(FILE + file.id, file.mimeType === FOLDER_MIME);
    }
    added.clear();
    const more = await syncSubscriptions(drive, topic, files, deadline(), ctx.store, {
      retries, discovery, throttle: () => { writesAfter = Date.now() + 15_000; },
    });
    previous = key;
    nextSync = more ? 0 : refreshAt;
  }
  let queued: ReturnType<typeof setTimeout> | undefined;
  function schedule() {
    if (busy || queued || stop.signal.aborted) return;
    queued = setTimeout(() => {
      queued = undefined;
      void sync().catch((error) => console.error("comment watch: subscription sync failed", error));
    }, Math.max(0, writesAfter - Date.now()));
  }
  function changed(file?: DriveFileMeta) {
    if (file && discovery?.root && !needsWatch(file)) return;
    if (file && (discovery?.targets.has(FILE + file.id) || (file.driveId && discovery?.targets.has(DRIVE + file.driveId)))) return;
    if (file) added.set(file.id, file);
    else refreshAt = 0;
    requested = true;
    schedule();
  }
  schedule();
  ctx.every(15_000, sync);
  ctx.every(1_000, async () => {
    if (Date.now() < retryAt) return;
    try {
      await receive(ctx, source, subscriber, queue, deadline());
    } catch (error) {
      if (stop.signal.aborted) return;
      retryAt = Date.now() + 30_000;
      throw error;
    }
  });
  return { changed, stop: () => { stop.abort(); clearTimeout(queued); } };
}
