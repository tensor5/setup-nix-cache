import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drain } from "../../src/drain";
import { DRAIN_REQUEST_FILE } from "../../src/state";

let dir: string;
const children: ChildProcess[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "drain-test-"));
});
afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
  rmSync(dir, { recursive: true, force: true });
});

const status = (drained: boolean) =>
  writeFileSync(
    join(dir, "status.json"),
    JSON.stringify({
      drained,
      uploaded: 3,
      failed: 1,
      pending: 2,
      updatedAt: "now",
    }),
  );

interface FakeDaemonOptions {
  /** Acknowledge a drain request by writing stats.json (default true). */
  ackDrain?: boolean;
  /** Exit after writing stats (false: linger, like an unreaped zombie). */
  exitAfterStats?: boolean;
}

/**
 * A fake dispatcher: on a drain request (or on SIGTERM) it writes
 * stats.json and a marker, then exits unless `exitAfterStats` is false.
 */
async function fakeDaemon(
  options: FakeDaemonOptions = {},
): Promise<ChildProcess> {
  const { ackDrain = true, exitAfterStats = true } = options;
  const script = `
    const fs = require("node:fs");
    const stats = (uploaded, marker) => {
      fs.writeFileSync(${JSON.stringify(dir)} + "/" + marker, "1");
      fs.writeFileSync(${JSON.stringify(join(dir, "stats.json"))},
        JSON.stringify({ uploaded, failed: 0, pending: 0 }));
      if (${exitAfterStats}) process.exit(0);
    };
    process.on("SIGTERM", () => stats(5, "got-sigterm"));
    console.log("ready");
    let acked = false;
    setInterval(() => {
      if (${ackDrain} && !acked &&
          fs.existsSync(${JSON.stringify(join(dir, DRAIN_REQUEST_FILE))})) {
        acked = true;
        stats(7, "got-drain");
      }
    }, 10);
  `;
  const child = spawn(process.execPath, ["-e", script], {
    stdio: ["ignore", "pipe", "ignore"],
  });
  children.push(child);
  await new Promise<void>((resolve) =>
    child.stdout?.once("data", () => resolve()),
  );
  writeFileSync(join(dir, "dispatcher.pid"), `${child.pid}\n`);
  return child;
}

describe("drain", () => {
  it("reads stats directly when there is no pid file", async () => {
    writeFileSync(
      join(dir, "stats.json"),
      JSON.stringify({ uploaded: 1, failed: 0, pending: 0 }),
    );
    const summary = await drain({ stateDir: dir, timeoutMs: 1000 });
    expect(summary).toEqual({
      stats: { uploaded: 1, failed: 0, pending: 0 },
      fromStatus: false,
      timedOut: false,
    });
  });

  it("requests a drain and returns the dispatcher's stats", async () => {
    await fakeDaemon();
    const summary = await drain({
      stateDir: dir,
      timeoutMs: 5000,
      pollMs: 20,
      graceMs: 5000,
    });
    expect(summary.timedOut).toBe(false);
    expect(summary.stats).toEqual({ uploaded: 7, failed: 0, pending: 0 });
    expect(existsSync(join(dir, "got-drain"))).toBe(true);
    expect(existsSync(join(dir, "got-sigterm"))).toBe(false);
  });

  it("does not trust a stale drained status", async () => {
    await fakeDaemon({ ackDrain: false });
    status(true);
    const summary = await drain({
      stateDir: dir,
      timeoutMs: 300,
      pollMs: 20,
      graceMs: 5000,
    });
    expect(summary.timedOut).toBe(true);
    expect(existsSync(join(dir, "got-sigterm"))).toBe(true);
  });

  it("stops waiting once stats exist even if the pid lingers", async () => {
    await fakeDaemon({ exitAfterStats: false });
    const began = Date.now();
    const summary = await drain({
      stateDir: dir,
      timeoutMs: 5000,
      pollMs: 20,
      graceMs: 5000,
    });
    expect(Date.now() - began).toBeLessThan(1000);
    expect(summary.timedOut).toBe(false);
    expect(summary.stats).toEqual({ uploaded: 7, failed: 0, pending: 0 });
  });

  it("times out without an ack and still stops the daemon", async () => {
    await fakeDaemon({ ackDrain: false });
    status(false);
    const summary = await drain({
      stateDir: dir,
      timeoutMs: 150,
      pollMs: 20,
      graceMs: 5000,
    });
    expect(summary.timedOut).toBe(true);
    expect(existsSync(join(dir, "got-sigterm"))).toBe(true);
    expect(summary.stats?.uploaded).toBe(5);
  });

  it("falls back to status.json when stats are missing", async () => {
    status(true);
    const summary = await drain({ stateDir: dir, timeoutMs: 1000 });
    expect(summary).toEqual({
      stats: { uploaded: 3, failed: 1, pending: 2 },
      fromStatus: true,
      timedOut: false,
    });
  });

  it("returns null stats when nothing was written", async () => {
    const summary = await drain({ stateDir: dir, timeoutMs: 1000 });
    expect(summary.stats).toBeNull();
  });
});
