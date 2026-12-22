import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readJson, writeAtomic } from "./util";

/**
 * Created by the post step to ask the dispatcher to upload the whole queue
 * and stop; the dispatcher acknowledges by writing `stats.json`.
 */
export const DRAIN_REQUEST_FILE = "drain-request";

export interface DaemonStatus {
  drained: boolean;
  uploaded: number;
  failed: number;
  pending: number;
  updatedAt: string;
}

export interface UploadStats {
  uploaded: number;
  failed: number;
  pending: number;
}

/**
 * Per-job state directory, isolated per bucket+endpoint combination. It
 * holds the signing key, so it lives in the runner's temporary directory
 * (cleaned after every job), never in the workspace.
 */
export function stateDirFor(bucket: string, endpoint: string): string {
  const base = process.env["RUNNER_TEMP"] || tmpdir();
  const digest = createHash("sha1")
    .update(`${bucket}|${endpoint}`)
    .digest("hex")
    .slice(0, 8);
  return join(base, "setup-nix-cache", digest);
}

export function initStateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  // Leftovers of an earlier run in the same job must not look like the
  // acknowledgement of the new dispatcher.
  for (const file of ["stats.json", "status.json", DRAIN_REQUEST_FILE]) {
    rmSync(join(dir, file), { force: true });
  }
  writeFileSync(join(dir, "queue"), "");
}

export function requestDrain(dir: string): void {
  const path = join(dir, DRAIN_REQUEST_FILE);
  writeAtomic(path, `${new Date().toISOString()}\n`);
}

export function readPidFile(dir: string): number | null {
  try {
    const raw = Number.parseInt(
      readFileSync(join(dir, "dispatcher.pid"), "utf8").trim(),
      10,
    );
    return Number.isFinite(raw) ? raw : null;
  } catch {
    return null;
  }
}

export function readStatusFile(dir: string): DaemonStatus | null {
  return readJson<DaemonStatus>(join(dir, "status.json"));
}

export function readStatsFile(dir: string): UploadStats | null {
  return readJson<UploadStats>(join(dir, "stats.json"));
}

export function stateExists(dir: string): boolean {
  return existsSync(dir);
}
