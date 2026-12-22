# Multi-user Nix as on GitHub-hosted runners: a NixOS VM with nix-daemon
# (systemd), a trusted "runner" user with passwordless sudo, and a private
# RustFS bucket. Runs the bundled action like the Actions runner does and
# checks that builds are uploaded and that nix-daemon substitutes from the
# private bucket with the credentials the action hands it.
{
  pkgs,
  action,
}: let
  bucket = "vm-cache";
  endpoint = "http://127.0.0.1:9000";
  accessKey = "vm-access-key";
  secretKey = "vm-secret-key";
  awsEnv = "AWS_ACCESS_KEY_ID=${accessKey} AWS_SECRET_ACCESS_KEY=${secretKey}";
  storeUrl = "s3://${bucket}/store?endpoint=${endpoint}";
  dropIn = "/run/systemd/system/nix-daemon.service.d/setup-nix-cache.conf";

  # Value of NAME from a GitHub file command ($GITHUB_ENV / $GITHUB_STATE):
  # NAME<<DELIMITER / value / DELIMITER.
  ghValue = pkgs.writeShellScript "gh-value" ''
    ${pkgs.gawk}/bin/awk -v name="$1" \
      'found { print; exit } index($0, name "<<") == 1 { found = 1 }' "$2"
  '';

  # The runner's view of the job: files and variables the Actions runner
  # provides to `main` and `post`.
  jobEnv = ''
    export RUNNER_TEMP=$HOME/runner-temp GITHUB_ENV=$HOME/github-env
    export GITHUB_STATE=$HOME/github-state
  '';
  inputs = ''"INPUT_BUCKET=${bucket}" "INPUT_S3-ENDPOINT=${endpoint}"'';

  runMain = pkgs.writeShellScript "run-main" ''
    set -eu
    ${jobEnv}
    mkdir -p "$RUNNER_TEMP"
    : > "$GITHUB_ENV"
    : > "$GITHUB_STATE"
    env ${awsEnv} ${inputs} "INPUT_PRIVATE-KEY=$(cat "$HOME/secret.key")" \
      node ${action}/dist/main.js
  '';

  # Built by the runner user without AWS variables: the daemon builds it
  # and runs the post-build hook; the action's uploader pushes it.
  build = pkgs.writeShellScript "build" ''
    set -eu
    ${jobEnv}
    NIX_USER_CONF_FILES="$(${ghValue} NIX_USER_CONF_FILES "$GITHUB_ENV")"
    E2E_NONCE="$(date +%s%N)"
    export NIX_USER_CONF_FILES E2E_NONCE
    nix build --impure --no-link --print-out-paths --expr '
      derivation {
        name = "tiny-vm";
        system = builtins.currentSystem;
        builder = "/bin/sh";
        args = [ "-c" "echo ''${builtins.getEnv "E2E_NONCE"} > $out" ];
      }' > "$HOME/built-path"
  '';

  verifyUpload = pkgs.writeShellScript "verify-upload" ''
    set -eu
    path="$(cat "$HOME/built-path")"
    pub="$(nix key convert-secret-to-public < "$HOME/secret.key")"
    for _ in $(seq 1 60); do
      if env ${awsEnv} nix store verify --store '${storeUrl}' \
        --trusted-public-keys "$pub" "$path"; then
        exit 0
      fi
      sleep 1
    done
    exit 1
  '';

  # No AWS variables here either: only nix-daemon can read the bucket. The
  # daemon cached "not found" for this path while building it, before the
  # upload: skip that negative cache entry.
  substitute = pkgs.writeShellScript "substitute" ''
    set -eu
    ${jobEnv}
    NIX_USER_CONF_FILES="$(${ghValue} NIX_USER_CONF_FILES "$GITHUB_ENV")"
    export NIX_USER_CONF_FILES
    nix-store --realise --option narinfo-cache-negative-ttl 0 \
      "$(cat "$HOME/built-path")"
  '';

  runPost = pkgs.writeShellScript "run-post" ''
    set -eu
    ${jobEnv}
    state="$(${ghValue} daemon-credentials "$GITHUB_STATE")"
    env ${inputs} "STATE_daemon-credentials=$state" node ${action}/dist/post.js
  '';
in {
  name = "setup-nix-cache-multi-user";

  nodes.machine = {
    virtualisation.memorySize = 2048;
    nix.settings = {
      experimental-features = ["nix-command"];
      trusted-users = ["root" "runner"];
      substituters = pkgs.lib.mkForce [];
    };
    users.users.runner = {
      isNormalUser = true;
      extraGroups = ["wheel"];
    };
    security.sudo.wheelNeedsPassword = false;
    environment.systemPackages = [pkgs.nodejs_24];
    systemd.services.rustfs = {
      wantedBy = ["multi-user.target"];
      serviceConfig = {
        ExecStart = "${pkgs.rustfs}/bin/rustfs server --address 127.0.0.1:9000 --access-key ${accessKey} --secret-key ${secretKey} /var/lib/rustfs";
        StateDirectory = "rustfs";
      };
    };
  };

  testScript = ''
    def runner(script):
        return machine.succeed(f"su - runner -c {script}")

    machine.wait_for_unit("multi-user.target")
    machine.wait_for_unit("rustfs.service")
    machine.wait_until_succeeds("${pkgs.curl}/bin/curl -sf ${endpoint}/health/ready")
    machine.succeed(
        "${pkgs.curl}/bin/curl -fsS -X PUT --aws-sigv4 aws:amz:us-east-1:s3 "
        "--user ${accessKey}:${secretKey} ${endpoint}/${bucket}"
    )

    with subtest("the bucket is private"):
        code = machine.succeed(
            "${pkgs.curl}/bin/curl -s -o /dev/null -w '%{http_code}' "
            "${endpoint}/${bucket}/store/nix-cache-info"
        )
        assert code == "403", f"anonymous read returned HTTP {code}"

    runner("'nix key generate-secret --key-name vm-cache > secret.key'")

    with subtest("setup hands the credentials to nix-daemon"):
        runner("${runMain}")
        machine.succeed("test -f ${dropIn}")
        machine.succeed("systemctl is-active nix-daemon")

    with subtest("a build by the runner is uploaded and signed"):
        runner("${build}")
        runner("${verifyUpload}")

    with subtest("nix-daemon substitutes from the private bucket"):
        path = runner("'cat built-path'").strip()
        machine.succeed(f"nix store delete --ignore-liveness {path}")
        machine.fail(f"test -e {path}")
        runner("${substitute}")
        machine.succeed(f"test -e {path}")

    with subtest("post drains and removes the credentials"):
        out = runner("${runPost}")
        assert "1 path(s) uploaded" in out, out
        machine.fail("test -e ${dropIn}")
        machine.fail("test -e /run/setup-nix-cache")
  '';
}
