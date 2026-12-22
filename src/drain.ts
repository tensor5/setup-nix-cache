import { setTimeout as sleep } from "node:timers/promises";
import {
  readPidFile,
  readStatsFile,
  readStatusFile,
  requestDrain,
} from "./state";
import type { UploadStats } from "./state";

export interface DrainOptions {
  stateDir: string;
  timeoutMs: number;
  pollMs?: number;
  graceMs?: number;
}

export interface DrainSummary {
  /** Final counters, or null when neither stats nor status are available. */
  stats: UploadStats | null;
  /** True when the stats come from `status.json` (no `stats.json`). */
  fromStatus: boolean;
  timedOut: boolean;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntil(
  done: () => boolean,
  deadline: number,
  intervalMs: number,
): Promise<void> {
  while (!done() && Date.now() < deadline) {
    await sleep(Math.min(intervalMs, Math.max(1, deadline - Date.now())));
  }
}

/**
 * Ask the dispatcher to upload the whole queue and stop, and wait (up to
 * `timeoutMs`) for its acknowledgement: `stats.json`, written only once the
 * queue has been consumed to its end. On timeout, SIGTERM it (in-flight
 * uploads finish, the rest stays pending), give it `graceMs` and report the
 * final counters.
 */
export async function drain(options: DrainOptions): Promise<DrainSummary> {
  const { stateDir, timeoutMs, pollMs = 500, graceMs = 15_000 } = options;
  const pid = readPidFile(stateDir);
  let timedOut = false;

  if (pid !== null && isAlive(pid)) {
    requestDrain(stateDir);
    // Stop at the final stats rather than at process exit: an orphaned
    // dispatcher may linger as a zombie where PID 1 does not reap children
    // (e.g. act's job containers).
    const deadline = Date.now() + timeoutMs;
    const finished = () => readStatsFile(stateDir) !== null || !isAlive(pid);
    await waitUntil(finished, deadline, pollMs);
    if (!readStatsFile(stateDir) && isAlive(pid)) {
      timedOut = true;
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        // already gone
      }
      await waitUntil(finished, Date.now() + graceMs, Math.min(50, pollMs));
    }
  }

  const stats = readStatsFile(stateDir);
  if (stats) return { stats, fromStatus: false, timedOut };
  const status = readStatusFile(stateDir);
  if (status) {
    return {
      stats: {
        uploaded: status.uploaded,
        failed: status.failed,
        pending: status.pending,
      },
      fromStatus: true,
      timedOut,
    };
  }
  return { stats: null, fromStatus: false, timedOut };
}
