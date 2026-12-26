# Repository Guidelines

GitHub Action (Node.js + TypeScript) that configures a signed Nix binary cache
on S3 (or S3-compatible storage). It does not install Nix: the workflow must
first install it with a separate action (e.g. `cachix/install-nix-action`). This
action registers the bucket as a substituter and a post-build hook (through
`NIX_USER_CONF_FILES`), and uploads built store paths asynchronously — it never
blocks the workflow.

## Nix Development Environment

- Enter with `nix develop` (or `direnv allow`; `.envrc` uses nix-direnv).
- `flake.nix` provides Bun, Node.js 24, actionlint, alejandra, bun2nix, and the
  E2E tooling (act, process-compose, RustFS, curl); its `formatter` attribute is
  alejandra, `packages.<system>.default` builds the bundles, and
  `checks.<system>.multi-user` (Linux only) is the NixOS VM test.
- Dependencies are managed by Bun: run `bun install` (`bun.lock` is committed).
  Its `postinstall` regenerates `bun.nix` (bun2nix, formatted with alejandra);
  commit it together with `bun.lock`.
- bun2nix comes from a fork with `bun.lock` v2 support
  (nix-community/bun2nix#110): switch the flake input back to
  `github:nix-community/bun2nix` once that PR is merged.
- Format Nix files with alejandra (`nix fmt`) before committing.

## Project Structure & Module Organization

- `action.yml` — action metadata; runs on `node24` with a `main` (setup) and a
  `post` (drain) entry point.
- `src/main.ts` — setup: validates the signing key, writes key, hook and
  `nix.conf` to the state dir, spawns the upload daemon, exports
  `NIX_USER_CONF_FILES`, and (multi-user) passes AWS credentials to
  `nix-daemon`.
- `src/signing-key.ts` — validates a Nix secret key and derives its public key.
- `src/credentials.ts` — resolves the AWS credentials as one complete set (the
  `s3-*` inputs if any is set, otherwise the environment; never mixed, so an
  inherited `AWS_SESSION_TOKEN` never reaches a third-party endpoint); `main`
  strips inherited credential variables from the uploader's environment.
- `src/daemon-credentials.ts` — installs/removes the runtime systemd drop-in
  that gives `nix-daemon` the job's AWS credentials (via `sudo`). `main` saves
  the cleanup marker before installing, so the post step's idempotent removal
  also undoes a partial installation.
- `src/post.ts` — post step entry point: reads inputs, calls `drain`, reports a
  summary, then removes the daemon credentials.
- `src/drain.ts` — writes the drain request, waits up to `drain-timeout` for the
  dispatcher's `stats.json` acknowledgement, SIGTERMs it only on timeout, reads
  final stats (falls back to `status.json`).
- `src/daemon.ts` — detached entry point: parses argv, wires signals to the
  dispatcher.
- `src/dispatcher.ts` — `runDispatcher`: consumes the queue and runs
  `nix copy --to s3://...` with bounded concurrency (`p-queue`, bundled into
  `dist/`) as one linear async flow; no `process.exit`. Never stops on its own:
  on a drain request it reads the whole queue, uploads everything and writes
  `stats.json` only once the queue is consumed to its end; SIGTERM is the forced
  stop (in-flight uploads finish, the rest stays pending).
- `src/cache-config.ts` — pure helpers: S3 URL construction (encoded query
  values), `nix.conf` body, `NIX_USER_CONF_FILES` value, systemd env file,
  `nix store info` parsing, post-build hook script.
- `src/util.ts` — small shared helpers: `errorMessage`, `positiveInt` (input
  parsing), `writeAtomic` (tmp file + rename) and `readJson`.
- `src/state.ts` — per-job state directory
  `$RUNNER_TEMP/setup-nix-cache/<hash of bucket+endpoint>/` (mode 0700: queue,
  status, stats, drain request, pid, daemon log, signing key, hook, `nix.conf`)
  shared by the three entry points; `initStateDir` removes stale
  status/stats/drain request.
- `dist/` — committed ESM bundles (`"type": "module"` in `package.json`) built
  by `bun build` (see the `build` script in `package.json`).
- `tests/unit/` — unit tests mirroring `src/` (`dispatcher` tests run the real
  dispatcher against a fake `nix` shell script; `hook` tests execute the
  generated hook with `/bin/sh`).
- `.github/workflows/e2e.yml` — end-to-end workflow (`workflow_dispatch`), kept
  as close as possible to the README usage example; two jobs, each a matrix over
  the supported Nix installers (`cachix/install-nix-action`,
  `DeterminateSystems/nix-installer-action`,
  `nixbuild/nix-quick-install-action`). `produce` installs Nix, registers the
  action with the `NIX_CACHE_SECRET_KEY` secret (AWS credentials from the job
  env, as `configure-aws-credentials` would export them), builds a tiny per-run
  derivation and ends, so the post step must drain the upload. `consume`
  (`needs: produce`, fresh store) builds the same derivation with `--max-jobs 0`
  (it can only be substituted from the cache) and checks with `nix store verify`
  that the path in the S3 cache is signed by the public key derived from that
  secret. The nonce is derived from the run id, attempt and installer in both
  jobs.
- `.github/actions/install-nix/action.yml` — local composite action that
  installs Nix with the installer given as input (used by both E2E jobs).
- `tests/e2e/tiny.nix` — the tiny derivation, parameterised by `E2E_NONCE`
  (build with `--impure -f`).
- `.github/workflows/check-dist.yml` — on push to `main` and pull requests:
  installs Nix, runs `nix build` and fails if the result differs from the
  committed `dist/` (`diff -r`, so new or deleted files count too).
- `.github/workflows/release-please.yml` — on push to `main`: release-please
  (authenticated as a GitHub App through `actions/create-github-app-token`, so
  its PRs trigger the other workflows; client ID in the `RELEASE_APP_CLIENT_ID`
  variable, private key in the `RELEASE_APP_PRIVATE_KEY` secret) keeps a release
  PR open; merging it tags `vX.Y.Z`, creates the GitHub release, and the
  workflow moves the floating tags `vX` and `vX.Y` to the release commit.
- `release-please-config.json` + `.release-please-manifest.json` —
  release-please configuration (`node` release type: bumps `package.json`,
  writes `CHANGELOG.md`; `extra-files` also bumps the full version in the README
  usage example, inside the `x-release-please-start-version` block) and current
  version; never edit the manifest or `CHANGELOG.md` by hand.
- `packages.default` (flake) — the bundles built from `src/` in the Nix sandbox
  (`bun run build`), with dependencies from `bun.nix` (bun2nix hook, hoisted
  linker like a local `bun install`).
- `bun.nix` — generated by bun2nix from `bun.lock`; never edit by hand.
- `tests/vm/multi-user.nix` — NixOS VM test (flake check `multi-user`):
  multi-user `nix-daemon`, trusted runner user with passwordless sudo, private
  RustFS bucket; runs the bundled `main`/`post` like the Actions runner and
  checks upload, signature, substitution through the daemon and credential
  cleanup.
- `tests/e2e/run.sh` + `tests/e2e/process-compose.yaml` — run the E2E workflow
  (both jobs) with `act` against a local RustFS S3 server. The script generates
  a throwaway signing key (passed to act as the `NIX_CACHE_SECRET_KEY` secret);
  process-compose starts RustFS, waits for its readiness probe, creates a
  throwaway bucket, runs `act` (all installers in parallel, or only those passed
  as arguments, e.g. `tests/e2e/run.sh determinate`), then stops everything and
  exits with act's exit code. Requires the dev shell and docker or podman.

## Build, Test, and Development Commands

Run inside the dev shell:

- `bun install` — install devDependencies.
- `bun run build` — bundle `src/main.ts`, `src/post.ts`, and `src/daemon.ts`
  into `dist/` with `bun build` (node target, ESM).
- `bun test` — run unit tests.
- `bun run format` — format with `bun fmt` (`bun fmt --check` to verify only;
  `dist/` is excluded via `.prettierignore`).
- `nix build && diff -r dist result` — check that the committed `dist/` is up to
  date.
- `bun run typecheck` — type check with `bun check` (uses `tsconfig.json`).
- `actionlint` — lint `.github/workflows/`.
- `nix build .#checks.x86_64-linux.multi-user` — multi-user VM test (needs KVM;
  run `bun run build` first, it tests `dist/`).
- `tests/e2e/run.sh` — end-to-end test via `act` against a local RustFS S3
  server (managed by process-compose); no AWS account or env vars needed.
  Requires docker or podman.

## Coding Style & Naming Conventions

- TypeScript strict mode, 2-space indent, 80-column lines; bun fmt for
  formatting.
- `camelCase` functions/variables, `PascalCase` classes, `kebab-case` file
  names.
- Never log secrets: redact the signing key, AWS credentials, and session tokens
  in all logs.

## Asynchronous Cache Synchronization

- The post-build hook only appends `$OUT_PATHS` to a queue file; it must never
  block or fail a build.
- A detached dispatcher (spawned by `main`) runs `nix copy --to s3://...` with
  at most `max-concurrent-uploads` concurrent copies, signing paths with the
  private key.
- The dispatcher stays alive until the post step asks it to stop (no idle
  timeout: builds can take arbitrarily long).
- The post step drains pending uploads up to `drain-timeout` through an explicit
  protocol: it creates `drain-request`, and the dispatcher acknowledges with
  `stats.json` after consuming the whole queue. Never rely on `status.json`'s
  `drained` flag for control: it can be stale. Upload failures and timeouts are
  reported but never fail the job.
- Only built store paths are uploaded (per-derivation), never a copy of
  `/nix/store`.
- Read access is configured by this action: `extra-substituters` +
  `extra-trusted-public-keys` (derived from the private key) in its own
  `nix.conf`, registered through `NIX_USER_CONF_FILES`. Multi-user Nix applies
  it only for trusted users; the daemon gets AWS credentials through a runtime
  systemd drop-in.

## Testing Guidelines

- Use `bun test`; import `describe`, `it`, `expect` (and `jest` for fake timers)
  from `bun:test`, never rely on globals or `@types/jest`; mock `nix` CLI calls
  and filesystem writes.
- Name tests `*.test.ts`; run `bun test` before pushing.

## Commit & Pull Request Guidelines

- Use Conventional Commits with one of these types: `feat:`, `fix:`, `build:`,
  `chore:`, `ci:`, `docs:`, `style:`, `refactor:`, `perf:`, `test:`.
- Keep the subject line at most 50 characters; wrap the body at 72 columns.
- PRs should describe the change, link issues, and flag input/output changes as
  breaking.
- Commit types drive releases: `fix:` bumps the patch, `feat:` the minor, a `!`
  or a `BREAKING CHANGE:` footer the major (only the minor before 1.0.0,
  `bump-minor-pre-major`); force a version with a `Release-As: X.Y.Z` footer.

## Security & Configuration Tips

- Pass the signing key via GitHub Secrets (or OIDC); never hardcode it.
- Keep the bucket policy minimal: read for substituters, write only where
  uploads are needed.
- The per-job state directory (`$RUNNER_TEMP/setup-nix-cache/<hash>/`) contains
  the signing key: keep it mode 0700 and never move it into the workspace.

## Agent-Specific Instructions

- Verify the repository state before assuming structure or commands.
- Do not add Nix installation logic; Nix is installed by a preceding action in
  the workflow (e.g. `cachix/install-nix-action`).
- Update this file as components are added.
