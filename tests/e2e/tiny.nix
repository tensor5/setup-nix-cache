# Trivial derivation (no nixpkgs needed) so the E2E test stays fast. The
# nonce (E2E_NONCE, read with `nix build --impure -f`) makes it unique per
# run, so it cannot be substituted from a persistent bucket by accident.
derivation {
  name = "tiny-e2e";
  system = builtins.currentSystem;
  builder = "/bin/sh";
  args = ["-c" "echo ${builtins.getEnv "E2E_NONCE"} > $out"];
}
