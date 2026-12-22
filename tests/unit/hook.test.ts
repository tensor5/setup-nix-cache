import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { postBuildHookScript } from "../../src/cache-config";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hook-test-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function runHook(queue: string, env: Record<string, string>) {
  const script = join(dir, "hook.sh");
  writeFileSync(script, postBuildHookScript(queue));
  chmodSync(script, 0o700);
  return spawnSync("/bin/sh", [script], { env, encoding: "utf8" });
}

describe("post-build hook", () => {
  it("appends each output path on its own line", () => {
    const queue = join(dir, "queue");
    writeFileSync(queue, "/nix/store/old\n");
    const result = runHook(queue, {
      OUT_PATHS: "/nix/store/a /nix/store/b /nix/store/c",
    });
    expect(result.status).toBe(0);
    expect(readFileSync(queue, "utf8")).toBe(
      "/nix/store/old\n/nix/store/a\n/nix/store/b\n/nix/store/c\n",
    );
  });

  it("does nothing when OUT_PATHS is unset or empty", () => {
    const queue = join(dir, "queue");
    writeFileSync(queue, "x\n");
    expect(runHook(queue, {}).status).toBe(0);
    expect(runHook(queue, { OUT_PATHS: "" }).status).toBe(0);
    expect(readFileSync(queue, "utf8")).toBe("x\n");
  });

  it("never fails or prints when the queue is not writable", () => {
    const result = runHook(join(dir, "missing-dir", "queue"), {
      OUT_PATHS: "/nix/store/a",
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("");
  });

  it("supports queue paths with spaces and single quotes", () => {
    const queue = join(dir, "it's a queue");
    const result = runHook(queue, { OUT_PATHS: "/nix/store/a" });
    expect(result.status).toBe(0);
    expect(existsSync(queue)).toBe(true);
    expect(readFileSync(queue, "utf8")).toBe("/nix/store/a\n");
  });
});
