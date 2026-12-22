import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import PQueue from "p-queue";
import { DRAIN_REQUEST_FILE } from "./state";
import type { DaemonStatus, UploadStats } from "./state";
import { writeAtomic } from "./util";

export interface DispatcherOptions {
  stateDir: string;
  s3Url: string;
  maxConcurrent: number;
  nixCommand?: string;
  pollMs?: number;
  shutdownForceMs?: number;
  log?: (message: string) => void;
}

export interface DispatcherHandle {
  /** Resolves with the final stats once the dispatcher has finished. */
  done: Promise<UploadStats>;
  /**
   * Request a graceful drain (same as creating the drain request file): read
   * the whole queue, upload every path, then resolve `done`.
   */
  drain(): void;
  /**
   * Request shutdown: pending paths are not started; resolves `done` as soon
   * as no upload is in flight (or after `shutdownForceMs`).
   */
  shutdown(): void;
}

/**
 * Consume the queue file in the state directory and run `nix copy` for each
 * path with bounded concurrency. Writes `status.json` continuously and
 * `stats.json` on finish. Never exits the process.
 *
 * The dispatcher never stops on its own (builds may take arbitrarily long
 * between two queue entries); it stops only when asked to:
 * - drain request (the post step creates `drain-request` in the state dir):
 *   the queue is read at once and in full, every path is uploaded, and
 *   `stats.json` is written only when the queue has been consumed up to its
 *   end with nothing pending or in flight. `stats.json` is thus the
 *   acknowledgement that every path queued before the request was handled;
 * - shutdown (SIGTERM): in-flight uploads finish, the rest stays pending.
 *
 * Concurrency is bounded by a `p-queue`; the lifecycle is one linear async
 * flow: poll until asked to stop, then drain or shut down, then finish.
 */
export function runDispatcher(options: DispatcherOptions): DispatcherHandle {
  const {
    stateDir,
    s3Url,
    maxConcurrent,
    nixCommand = "nix",
    pollMs = 500,
    shutdownForceMs = 60_000,
    log = () => {},
  } = options;

  const queuePath = join(stateDir, "queue");
  const statusPath = join(stateDir, "status.json");
  const statsPath = join(stateDir, "stats.json");
  const drainRequestPath = join(stateDir, DRAIN_REQUEST_FILE);

  const queue = new PQueue({ concurrency: maxConcurrent });
  let offset = 0;
  let remainder = "";
  let uploaded = 0;
  let failed = 0;
  // Paths dropped from the queue by a shutdown: they stay pending.
  let abandoned = 0;
  let drainRequested = false;
  let shutdownRequested = false;
  let finished = false;
  // Resolved by `drain()`/`shutdown()` to interrupt the poll sleep.
  let wake = () => {};
  let onShutdown = () => {};
  const shutdownSignal = new Promise<void>((resolve) => {
    onShutdown = resolve;
  });

  function queueSize(): number {
    try {
      return statSync(queuePath).size;
    } catch {
      return offset;
    }
  }

  function pendingCount(): number {
    return queue.size + abandoned;
  }

  function writeStatus(): void {
    const status: DaemonStatus = {
      drained:
        queue.size === 0 &&
        queue.pending === 0 &&
        offset >= queueSize() &&
        remainder.trim() === "",
      uploaded,
      failed,
      pending: pendingCount(),
      updatedAt: new Date().toISOString(),
    };
    writeAtomic(statusPath, JSON.stringify(status));
  }

  // p-queue emits `next` after updating its counters, once per finished upload.
  const onNext = () => {
    if (!finished) writeStatus();
  };
  queue.addEventListener("next", onNext);

  /** Run `nix copy` for one path. Settles exactly once, never rejects. */
  function copy(storePath: string): Promise<void> {
    return new Promise((resolve) => {
      const child = spawn(nixCommand, ["copy", "--to", s3Url, storePath], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      let settled = false;
      const settle = (success: boolean, message: string) => {
        if (settled) return;
        settled = true;
        if (success) uploaded += 1;
        else failed += 1;
        log(message);
        resolve();
      };
      // Drain stdout so a chatty child can never block on a full pipe.
      child.stdout?.resume();
      let stderrTail = "";
      child.stderr?.on("data", (chunk: Buffer) => {
        stderrTail = (stderrTail + chunk.toString()).slice(-4000);
      });
      child.on("error", (error: Error) => {
        settle(
          false,
          `upload did not start for ${storePath}: ${error.message}`,
        );
      });
      child.on("exit", (code: number | null) => {
        if (code === 0) settle(true, `uploaded ${storePath}`);
        else
          settle(
            false,
            `upload failed for ${storePath} (exit ${code}): ${stderrTail.trim().slice(-500)}`,
          );
      });
    });
  }

  function enqueue(storePath: string): void {
    void queue.add(() => copy(storePath));
  }

  function pump(): void {
    const size = queueSize();
    if (size < offset) {
      offset = 0;
      remainder = "";
    }
    if (size === offset) return;
    const length = size - offset;
    const buffer = Buffer.alloc(length);
    const fd = openSync(queuePath, "r");
    try {
      readSync(fd, buffer, 0, length, offset);
      offset = size;
    } finally {
      closeSync(fd);
    }
    const lines = (remainder + buffer.toString("utf8")).split("\n");
    remainder = lines.pop() ?? "";
    for (const line of lines) {
      const storePath = line.trim();
      if (storePath) enqueue(storePath);
    }
  }

  /** Sleep for `ms`, or less if `drain()`/`shutdown()` wakes us up. */
  function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }

  /** Upload everything in the queue file, until it is consumed to its end. */
  async function drainQueue(): Promise<void> {
    log("drain requested, uploading the rest of the queue");
    while (!shutdownRequested) {
      pump();
      await Promise.race([queue.onIdle(), shutdownSignal]);
      if (shutdownRequested) return;
      pump();
      if (queue.size > 0 || queue.pending > 0) continue;
      // Nothing more is expected: a last line without newline counts too.
      const trailing = remainder.trim();
      if (trailing !== "") {
        remainder = "";
        enqueue(trailing);
        continue;
      }
      if (offset >= queueSize()) return;
    }
  }

  /** Wait for running uploads, at most `shutdownForceMs`. */
  async function waitInFlight(): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const force = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, shutdownForceMs);
      timer.unref();
    });
    await Promise.race([queue.onIdle(), force]);
    clearTimeout(timer);
  }

  async function run(): Promise<UploadStats> {
    while (!drainRequested && !shutdownRequested) {
      await sleep(pollMs);
      if (shutdownRequested) break;
      if (drainRequested || existsSync(drainRequestPath)) {
        drainRequested = true;
        break;
      }
      pump();
      writeStatus();
    }
    // A shutdown can also interrupt the drain: it wins.
    if (!shutdownRequested) await drainQueue();
    if (shutdownRequested) await waitInFlight();

    finished = true;
    queue.removeEventListener("next", onNext);
    writeStatus();
    const stats: UploadStats = {
      uploaded,
      failed,
      pending: pendingCount(),
    };
    // Atomic, so the post step never reads a partial file.
    writeAtomic(statsPath, JSON.stringify(stats));
    log(
      `daemon finished: ${stats.uploaded} uploaded, ${stats.failed} failed, ${stats.pending} pending`,
    );
    return stats;
  }

  log(`daemon started (max concurrent uploads: ${maxConcurrent})`);
  return {
    done: run(),
    drain() {
      if (finished || shutdownRequested) return;
      drainRequested = true;
      wake();
    },
    shutdown() {
      if (finished || shutdownRequested) return;
      shutdownRequested = true;
      log(`shutdown requested, ${queue.pending} in-flight upload(s)`);
      abandoned = queue.size;
      queue.clear();
      onShutdown();
      wake();
    },
  };
}
