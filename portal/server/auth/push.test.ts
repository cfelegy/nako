import { expect, test } from "bun:test";
import { createECDH, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pusher, Vapid, encrypt, type PushRequest } from "./push.ts";

test("VAPID persists a P-256 key, signs push headers, and Pusher drops 410 subscriptions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nako-push-test-"));
  const keyPath = join(dir, "vapid.pem");
  try {
    const vapid1 = new Vapid(keyPath, "mailto:test@example.test", { clock: () => 1_700_000_000 });
    const vapid2 = new Vapid(keyPath, "mailto:test@example.test", { clock: () => 1_700_000_000 });
    expect(vapid1.publicKey).toBe(vapid2.publicKey);

    const authHeader = vapid1.header("https://push.example.test/sub/1");
    expect(authHeader).toMatch(/^vapid t=[^.]+\.[^.]+\.[^,]+, k=/);

    const receiver = createECDH("prime256v1");
    receiver.generateKeys();
    const p256dh = receiver.getPublicKey().toString("base64url");
    const auth = randomBytes(16).toString("base64url");

    const ciphertext = encrypt(Buffer.from('{"title":"hi"}'), p256dh, auth);
    expect(ciphertext.length).toBeGreaterThan(86);

    const removed: string[] = [];
    const sent: Array<{ url: string; req: PushRequest }> = [];
    const store = {
      pushes: () => [
        { endpoint: "https://push.example.test/ok", keys: { p256dh, auth } },
        { endpoint: "https://push.example.test/gone", keys: { p256dh, auth } },
      ],
      removePush: (endpoint: string) => { removed.push(endpoint); },
    };
    const pusher = new Pusher(
      async (url, req) => {
        sent.push({ url, req });
        return { status: url.endsWith("/gone") ? 410 : 201 };
      },
      store,
      vapid1,
      { log: () => {} },
    );

    const delivered = await pusher.notify("Nako", "done", "sess-1");
    expect(delivered).toBe(1);
    expect(sent).toHaveLength(2);
    expect(removed).toEqual(["https://push.example.test/gone"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
