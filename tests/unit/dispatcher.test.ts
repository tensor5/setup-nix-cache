import { afterEach, beforeEach, describe, expect, it, jest } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDispatcher } from "../../src/dispatcher";
import type { DispatcherHandle } from "../../src/dispatcher";
import { requestDrain } from "../../src/state";
import type { DaemonStatus } from "../../src/state";

const URL = "s3://bucket/store?region=us-east-1";
let dir: string;
let state: string;
let fakeNix: string;
let handle: DispatcherHandle | undefined;

function lines(file: string): string[] {
  const path = join(dir, file);
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter(Boolean);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function start(
  overrides: Partial<Parameters<typeof runDispatcher>[0]> = {},
): DispatcherHandle {
  handle = runDispatcher({
    stateDir: state,
    s3Url: URL,
    maxConcurrent: 2,
    nixCommand: fakeNix,
    pollMs: 20,
    ...overrides,
  });
  return handle;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "dispatcher-test-"));
  state = join(dir, "state");
  mkdirSync(state);
  mkdirSync(join(dir, "inflight"));
  writeFileSync(join(state, "queue"), "");
  fakeNix = join(dir, "fake-nix");
  writeFileSync(
    fakeNix,
    `#!/bin/sh
d=${JSON.stringify(dir)}
echo "$*" >> "$d/calls.log"
touch "$d/inflight/$$"
ls "$d/inflight" | wc -l | tr -d ' ' >> "$d/inflight.log"
sleep "$(cat "$d/sleep" 2>/dev/null || echo 0.1)"
rm -f "$d/inflight/$$"
case "$4" in *fail*) echo "boom" >&2; exit 1;; esac
exit 0
`,
  );
  chmodSync(fakeNix, 0o755);
});

afterEach(async () => {
  jest.useRealTimers();
  handle?.shutdown();
  await handle?.done;
  handle = undefined;
  rmSync(dir, { recursive: true, force: true });
});

const queue = (text: string) => appendFileSync(join(state, "queue"), text);

/** Start the dispatcher, ask it to drain right away and wait for it. */
function startAndDrain(
  overrides: Partial<Parameters<typeof runDispatcher>[0]> = {},
) {
  const started = start(overrides);
  started.drain();
  return started.done;
}
const readJson = <T>(file: string): T =>
  JSON.parse(readFileSync(join(state, file), "utf8")) as T;

describe("runDispatcher", () => {
  it("uploads every queued path once with the expected arguments", async () => {
    queue("/nix/store/a\n\n  \n/nix/store/b\n");
    const stats = await startAndDrain();
    expect(stats).toEqual({ uploaded: 2, failed: 0, pending: 0 });
    expect(lines("calls.log").sort()).toEqual([
      `copy --to ${URL} /nix/store/a`,
      `copy --to ${URL} /nix/store/b`,
    ]);
  });

  it("never exceeds maxConcurrent", async () => {
    writeFileSync(join(dir, "sleep"), "0.2");
    queue(
      ["/nix/store/1", "/nix/store/2", "/nix/store/3", "/nix/store/4"]
        .concat(["/nix/store/5", "/nix/store/6"])
        .join("\n") + "\n",
    );
    const stats = await startAndDrain({ maxConcurrent: 2 });
    expect(stats.uploaded).toBe(6);
    const peak = Math.max(...lines("inflight.log").map(Number));
    expect(peak).toBeLessThanOrEqual(2);
    expect(peak).toBe(2);
  });

  it("does not split a line written in two chunks", async () => {
    const { done, drain } = start();
    queue("/nix/store/par");
    await sleep(100);
    expect(lines("calls.log")).toEqual([]);
    queue("tial\n");
    drain();
    const stats = await done;
    expect(stats.uploaded).toBe(1);
    expect(lines("calls.log")).toEqual([`copy --to ${URL} /nix/store/partial`]);
  });

  it("counts failures and successes and reports drained status", async () => {
    queue("/nix/store/ok\n/nix/store/fail1\n/nix/store/ok2\n");
    const stats = await startAndDrain();
    expect(stats).toEqual({ uploaded: 2, failed: 1, pending: 0 });
    expect(readJson("stats.json")).toEqual(stats);
    const status = readJson<DaemonStatus>("status.json");
    expect(status.drained).toBe(true);
    expect(status.uploaded).toBe(2);
    expect(status.failed).toBe(1);
  });

  it("is not drained while uploads are running", async () => {
    writeFileSync(join(dir, "sleep"), "0.5");
    queue("/nix/store/slow\n");
    const { done, drain } = start();
    await sleep(150);
    expect(readJson<DaemonStatus>("status.json").drained).toBe(false);
    drain();
    await done;
    expect(readJson<DaemonStatus>("status.json").drained).toBe(true);
  });

  it("shuts down promptly when idle and writes stats", async () => {
    const { done, shutdown } = start({ shutdownForceMs: 60_000 });
    await sleep(60);
    const began = Date.now();
    shutdown();
    const stats = await done;
    expect(Date.now() - began).toBeLessThan(1000);
    expect(stats).toEqual({ uploaded: 0, failed: 0, pending: 0 });
    expect(existsSync(join(state, "stats.json"))).toBe(true);
  });

  it("waits for in-flight uploads on shutdown and leaves the rest pending", async () => {
    writeFileSync(join(dir, "sleep"), "0.4");
    queue("/nix/store/a\n/nix/store/b\n/nix/store/c\n");
    const { done, shutdown } = start({ maxConcurrent: 1 });
    await sleep(150);
    expect(lines("calls.log")).toHaveLength(1);
    const began = Date.now();
    shutdown();
    let resolved = false;
    void done.then(() => {
      resolved = true;
    });
    await sleep(100);
    expect(resolved).toBe(false);
    const stats = await done;
    expect(Date.now() - began).toBeGreaterThanOrEqual(150);
    expect(stats).toEqual({ uploaded: 1, failed: 0, pending: 2 });
    expect(lines("calls.log")).toHaveLength(1);
  });

  it("stops after shutdownForceMs when an upload hangs", async () => {
    writeFileSync(join(dir, "sleep"), "2");
    queue("/nix/store/a\n");
    const { done, shutdown } = start({ shutdownForceMs: 300 });
    await sleep(100);
    expect(lines("calls.log")).toHaveLength(1);
    const began = Date.now();
    shutdown();
    const stats = await done;
    const elapsed = Date.now() - began;
    expect(elapsed).toBeGreaterThanOrEqual(250);
    expect(elapsed).toBeLessThan(550);
    expect(stats).toEqual({ uploaded: 0, failed: 0, pending: 0 });
  });

  it("counts a missing nix command as failed without crashing", async () => {
    queue("/nix/store/a\n");
    const stats = await startAndDrain({
      nixCommand: join(dir, "does-not-exist"),
    });
    expect(stats).toEqual({ uploaded: 0, failed: 1, pending: 0 });
  });

  it("keeps running while idle until it is asked to stop", async () => {
    // Simulated clock: a slow first build, well past the old 10 s idle exit.
    jest.useFakeTimers();
    const began = Date.now();
    const { done, drain } = start({ pollMs: 500 });
    let resolved = false;
    void done.then(() => {
      resolved = true;
    });
    jest.advanceTimersByTime(60_000);
    await Promise.resolve();
    expect(resolved).toBe(false);
    expect(existsSync(join(state, "stats.json"))).toBe(false);
    // Still polling: the last status was written at the simulated end.
    const status = readJson<DaemonStatus>("status.json");
    expect(Date.parse(status.updatedAt) - began).toBeGreaterThanOrEqual(60_000);
    queue("/nix/store/late\n");
    jest.advanceTimersByTime(500);
    jest.useRealTimers();
    drain();
    const stats = await done;
    expect(stats).toEqual({ uploaded: 1, failed: 0, pending: 0 });
    expect(lines("calls.log")).toEqual([`copy --to ${URL} /nix/store/late`]);
  });

  it("drains paths queued right before the request", async () => {
    // Polling far slower than the test: only the drain request reads them.
    const { done, drain } = start({ pollMs: 60_000 });
    queue("/nix/store/a\n");
    await sleep(50);
    queue("/nix/store/b\n/nix/store/c\n");
    drain();
    const stats = await done;
    expect(stats).toEqual({ uploaded: 3, failed: 0, pending: 0 });
    expect(lines("calls.log")).toHaveLength(3);
  });

  it("drains when the request file appears and acks with stats", async () => {
    queue("/nix/store/a\n");
    const { done } = start();
    await sleep(100);
    queue("/nix/store/b\n");
    requestDrain(state);
    const stats = await done;
    expect(stats).toEqual({ uploaded: 2, failed: 0, pending: 0 });
    expect(readJson("stats.json")).toEqual(stats);
  });

  it("uploads a final line without a newline when draining", async () => {
    queue("/nix/store/a\n/nix/store/tail");
    const stats = await startAndDrain();
    expect(stats).toEqual({ uploaded: 2, failed: 0, pending: 0 });
    expect(lines("calls.log").sort()).toEqual([
      `copy --to ${URL} /nix/store/a`,
      `copy --to ${URL} /nix/store/tail`,
    ]);
  });
});
