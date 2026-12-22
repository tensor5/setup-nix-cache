import { spawn, spawnSync } from "node:child_process";
import { closeSync, openSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import * as core from "@actions/core";
import {
  nixConf,
  nixUserConfFiles,
  parseStoreInfo,
  postBuildHookScript,
  s3CacheUrl,
} from "./cache-config";
import type { StoreInfo } from "./cache-config";
import { CREDENTIAL_VARS, resolveCredentials } from "./credentials";
import { installDaemonCredentials } from "./daemon-credentials";
import { publicKeyFromSecret } from "./signing-key";
import { initStateDir, stateDirFor } from "./state";
import { errorMessage, positiveInt } from "./util";

function storeInfo(): StoreInfo | null {
  const result = spawnSync("nix", ["store", "info", "--json"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    return result.status === 0 ? parseStoreInfo(result.stdout) : null;
  } catch {
    return null;
  }
}

function main(): void {
  const bucket = core.getInput("bucket", { required: true });
  const privateKey = core.getInput("private-key", { required: true });
  const regionInput = core.getInput("region");
  const region =
    regionInput ||
    process.env["AWS_DEFAULT_REGION"] ||
    process.env["AWS_REGION"] ||
    "";
  const endpoint = core.getInput("s3-endpoint");
  const maxConcurrent = positiveInt(core.getInput("max-concurrent-uploads"), 4);

  const credentials = resolveCredentials(
    {
      accessKeyId: core.getInput("s3-access-key-id"),
      secretAccessKey: core.getInput("s3-secret-access-key"),
      sessionToken: core.getInput("s3-session-token"),
    },
    process.env,
  );
  if (region) credentials["AWS_DEFAULT_REGION"] = region;

  const publicKey = publicKeyFromSecret(privateKey);
  const state = stateDirFor(bucket, endpoint);
  initStateDir(state);

  const keyFile = join(state, "signing.key");
  writeFileSync(keyFile, `${privateKey}\n`, { mode: 0o600 });
  const hookFile = join(state, "post-build-hook.sh");
  writeFileSync(hookFile, postBuildHookScript(join(state, "queue")), {
    mode: 0o700,
  });

  // With a custom endpoint, only an explicit region goes into the URL: the
  // AWS_* fallbacks usually name an AWS region (e.g. from
  // configure-aws-credentials) that S3-compatible servers may reject.
  const location = {
    bucket,
    region: (endpoint ? regionInput : region) || undefined,
    endpoint: endpoint || undefined,
  };
  const cacheUrl = s3CacheUrl(location);
  const uploadUrl = s3CacheUrl({
    ...location,
    extraParams: { "secret-key": keyFile, compression: "zstd" },
  });

  // Start the uploader before NIX_USER_CONF_FILES is exported below, so its
  // `nix copy` never sees our post-build hook.
  // Only the resolved credentials: no inherited AWS_SESSION_TOKEN.
  const daemonEnv = { ...process.env };
  for (const name of CREDENTIAL_VARS) delete daemonEnv[name];
  const daemonPath = join(import.meta.dirname, "daemon.js");
  const logFd = openSync(join(state, "daemon.log"), "a");
  const daemon = spawn(
    process.execPath,
    [daemonPath, state, uploadUrl, String(maxConcurrent)],
    {
      detached: true,
      stdio: ["ignore", logFd, logFd],
      env: { ...daemonEnv, ...credentials },
    },
  );
  closeSync(logFd);
  if (daemon.pid !== undefined) {
    writeFileSync(join(state, "dispatcher.pid"), `${daemon.pid}\n`);
  }
  daemon.unref();

  const info = storeInfo();

  // Read access and the post-build hook, for every later step. Through a
  // daemon, Nix applies these settings only for trusted users.
  const confFile = join(state, "nix.conf");
  writeFileSync(
    confFile,
    nixConf({ substituter: cacheUrl, publicKey, postBuildHook: hookFile }),
    { mode: 0o644 },
  );
  core.exportVariable(
    "NIX_USER_CONF_FILES",
    nixUserConfFiles(confFile, process.env, homedir()),
  );

  if (!info) {
    core.warning(
      "could not query the Nix store (nix store info); assuming single-user Nix",
    );
  } else if (!info.trusted) {
    core.warning(
      "this user is not in the nix-daemon's trusted-users: the daemon ignores the cache substituter and the post-build hook, so nothing is read from or uploaded to the cache",
    );
  }

  if (info?.daemon) {
    // The daemon substitutes on behalf of the client, with its own
    // environment: hand it the job's credentials for private buckets.
    if (
      !credentials["AWS_ACCESS_KEY_ID"] ||
      !credentials["AWS_SECRET_ACCESS_KEY"]
    ) {
      core.info(
        "no AWS credentials found; the nix-daemon reads the cache anonymously",
      );
    } else {
      // Mark before touching system files: the post step's (idempotent)
      // cleanup must run even after a partial installation.
      core.saveState("daemon-credentials", "installed");
      try {
        installDaemonCredentials(credentials);
      } catch (error) {
        const message = errorMessage(error);
        core.warning(
          `could not pass AWS credentials to the nix-daemon (needs passwordless sudo and systemd); reads from a private bucket will fail: ${message}`,
        );
      }
    }
  }

  core.info(`Nix S3 cache configured: ${cacheUrl} (key ${publicKey})`);
  core.info(
    `Async uploads started (state: ${state}, log: ${join(state, "daemon.log")})`,
  );
}

try {
  main();
} catch (error) {
  core.setFailed(errorMessage(error));
}
