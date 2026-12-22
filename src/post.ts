import * as core from "@actions/core";
import { removeDaemonCredentials } from "./daemon-credentials";
import { drain } from "./drain";
import { stateDirFor, stateExists } from "./state";
import { errorMessage, positiveInt } from "./util";

async function main(): Promise<void> {
  try {
    await drainUploads();
  } finally {
    // After draining: the uploads no longer need the daemon's credentials.
    if (core.getState("daemon-credentials") === "installed") {
      try {
        removeDaemonCredentials();
      } catch (error) {
        const message = errorMessage(error);
        core.warning(
          `setup-nix-cache: could not remove the nix-daemon's AWS credentials: ${message}`,
        );
      }
    }
  }
}

async function drainUploads(): Promise<void> {
  const bucket = core.getInput("bucket");
  const endpoint = core.getInput("s3-endpoint");
  if (!bucket) {
    core.info("setup-nix-cache: no bucket configured, nothing to drain");
    return;
  }
  const dir = stateDirFor(bucket, endpoint);
  if (!stateExists(dir)) {
    core.info("setup-nix-cache: no upload state found, nothing to drain");
    return;
  }

  const timeoutMs = positiveInt(core.getInput("drain-timeout"), 600) * 1000;
  const { stats, timedOut } = await drain({ stateDir: dir, timeoutMs });

  if (stats) {
    core.info(
      `setup-nix-cache: ${stats.uploaded} path(s) uploaded to s3://${bucket}/store, ${stats.failed} failed, ${stats.pending} still pending`,
    );
  } else {
    core.warning(
      "setup-nix-cache: no final upload stats found; check the daemon log in the state directory",
    );
  }
  if (timedOut) {
    core.warning(
      `setup-nix-cache: uploads did not finish within drain-timeout (${Math.round(timeoutMs / 1000)}s); some paths may be missing from the cache`,
    );
  }
}

main().catch((error: unknown) => {
  const message = errorMessage(error);
  core.warning(`setup-nix-cache: post step failed (non-fatal): ${message}`);
});
