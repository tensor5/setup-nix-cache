import { readFileSync, renameSync, writeFileSync } from "node:fs";

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Parse a positive integer: empty, non-numeric or zero values give the
 * fallback, negative values are clamped to 1.
 */
export function positiveInt(raw: string | undefined, fallback: number): number {
  return Math.max(1, Number.parseInt(raw || String(fallback), 10) || fallback);
}

/** Write through a temporary file, so readers never see a partial file. */
export function writeAtomic(path: string, data: string): void {
  writeFileSync(`${path}.tmp`, data);
  renameSync(`${path}.tmp`, path);
}

/** Parse a JSON file; null when it is missing or invalid. */
export function readJson<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}
