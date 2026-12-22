import { spawnSync } from "node:child_process";
import { dirname } from "node:path";
import { systemdEnvFile } from "./cache-config";

// Under /run: root-owned, and gone on reboot.
const CREDENTIALS_DIR = "/run/setup-nix-cache";
const ENV_FILE = `${CREDENTIALS_DIR}/aws.env`;
const DROP_IN = "/run/systemd/system/nix-daemon.service.d/setup-nix-cache.conf";

function sudo(args: string[], input?: string): void {
  const result = spawnSync("sudo", ["-n", ...args], {
    encoding: "utf8",
    input,
    stdio: ["pipe", "ignore", "pipe"],
  });
  if (result.status !== 0) {
    const reason = (result.stderr || result.error?.message || "").trim();
    throw new Error(`sudo ${args[0]} failed: ${reason}`);
  }
}

/**
 * Write a root-owned file from stdin. `cat` reads stdin instead of
 * reopening /dev/stdin, which fails for the socket Node uses as stdin.
 */
function sudoWrite(path: string, content: string, umask: string): void {
  sudo(["sh", "-c", `umask ${umask} && cat > "$1"`, "sh", path], content);
}

function restartNixDaemon(): void {
  sudo(["systemctl", "daemon-reload"]);
  sudo(["systemctl", "restart", "nix-daemon"]);
}

/**
 * Give the multi-user nix-daemon the job's AWS credentials, so that it can
 * substitute from a private bucket: a runtime systemd drop-in loads a
 * root-only environment file, then the daemon is restarted. File contents
 * go through stdin, never on a command line.
 */
export function installDaemonCredentials(vars: Record<string, string>): void {
  const env = systemdEnvFile(vars);
  sudo(["install", "-d", "-m", "700", CREDENTIALS_DIR]);
  sudoWrite(ENV_FILE, env, "077");
  sudo(["install", "-d", "-m", "755", dirname(DROP_IN)]);
  sudoWrite(DROP_IN, `[Service]\nEnvironmentFile=${ENV_FILE}\n`, "022");
  restartNixDaemon();
}

/** Undo installDaemonCredentials, so credentials do not outlive the job. */
export function removeDaemonCredentials(): void {
  sudo(["rm", "-rf", CREDENTIALS_DIR, DROP_IN]);
  restartNixDaemon();
}
