import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EnvironmentsError, parse as parseEnvironments } from "./environments.ts";
import { parseVersion } from "./machine_job.ts";
import { MachineLoad } from "./machine_load.ts";
import { ReleaseUpdate, ref } from "./release_update.ts";
import { RestartPanel } from "./restart_panel.ts";

test("parseVersion parses agent version lines", () => {
  expect(parseVersion("Nako Agent v0.4.1 (2026-12-01) · nightly · commit 1234567")).toEqual({
    version: "v0.4.1",
    date: "2026-12-01",
    channel: "nightly",
    commit: "1234567",
    line: "Nako Agent v0.4.1 (2026-12-01) · nightly · commit 1234567",
  });
  expect(parseVersion("not a version")).toBeNull();
});

test("MachineLoad computes memory and rolling CPU percentages from proc files", () => {
  const proc = mkdtempSync(join(tmpdir(), "nako-proc-"));
  try {
    writeFileSync(join(proc, "meminfo"), "MemTotal: 10000 kB\nMemAvailable: 2500 kB\n");
    writeFileSync(join(proc, "stat"), "cpu  100 0 100 800 0 0 0 0\n");
    let now = 0;
    const load = new MachineLoad(proc, { clock: () => now });
    expect(load.available).toBe(true);
    now = 10;
    writeFileSync(join(proc, "stat"), "cpu  150 0 150 900 0 0 0 0\n");
    const reading = load.read();
    expect(reading.memory.percent).toBe(75);
    expect(reading.cpu.percent).toBe(50);
  } finally {
    rmSync(proc, { recursive: true, force: true });
  }
});

test("Environments.parse validates JSON and filters non-http links", () => {
  const listed = parseEnvironments(JSON.stringify({
    title: "Dev Stacks",
    environments: [
      {
        name: "api",
        status: "running",
        memory: 1024,
        links: [
          { label: "App", url: "https://api.example.test" },
          { label: "Bad", url: "javascript:alert(1)" },
        ],
      },
    ],
  }));
  expect(listed.title).toBe("Dev Stacks");
  expect(listed.environments).toHaveLength(1);
  expect(listed.environments[0]!.links).toEqual([{ label: "App", url: "https://api.example.test" }]);
  expect(() => parseEnvironments("not json")).toThrow(EnvironmentsError);
});

test("ReleaseUpdate detects available updates and commit notes", async () => {
  const root = mkdtempSync(join(tmpdir(), "nako-rel-"));
  try {
    mkdirSync(join(root, "current/scripts"), { recursive: true });
    writeFileSync(join(root, "current/VERSION"), "0.4.0-nightly.20261201.aaaaaaa\n");
    writeFileSync(join(root, "current/scripts/install.sh"), "repo=https://github.com/ExampleOrg/nako/releases\n");
    expect(ref("0.4.0-nightly.20261201.aaaaaaa")).toBe("aaaaaaa");
    expect(ref("0.4.0")).toBe("v0.4.0");

    const updater = new ReleaseUpdate(root, {
      run: async () => [0, "0.4.0-nightly.20261202.bbbbbbb\n"],
      fetch: async () => ({ commits: [{ commit: { message: "Fix bug\n\ndetails" } }] }),
      clock: () => 100,
    });
    const view = await updater.view(true);
    expect(view?.available).toBe(true);
    expect(view?.changes).toEqual(["Fix bug"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("RestartPanel transitions through waiting -> restarting -> done", async () => {
  const meta = new Map<string, unknown>();
  let instance = "inst-1";
  let work: unknown[] = [{ turn: "t1" }];
  let started = 0;
  const panel = new RestartPanel({
    store: {
      meta: (k, fb) => (meta.has(k) ? meta.get(k) : fb),
      setMeta: (k, v) => meta.set(k, v),
    },
    hub: {
      connected: true,
      backend: {
        restart_work: async () => ({ instance, work }),
        restart_thread: async () => "Pause requested",
        gateway_handoff: async () => ({}),
      },
    },
    ops: {
      running: () => false,
      start: async () => { started++; },
    },
  });

  const s1 = await panel.request({ action: "start" });
  expect(s1.phase).toBe("waiting");
  work = [];
  await panel.tick();
  expect(started).toBe(1);
  expect(panel.plan().phase).toBe("restarting");
  instance = "inst-2";
  await panel.tick();
  expect(panel.plan().phase).toBe("done");
});
