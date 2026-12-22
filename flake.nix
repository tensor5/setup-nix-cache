{
  description = "GitHub Action that configures a signed Nix binary cache on S3 and uploads built store paths asynchronously";

  inputs = {
    # Fork with bun.lock v2/v3 support (nix-community/bun2nix#110); switch
    # back to github:nix-community/bun2nix once it is merged.
    bun2nix.url = "github:Mic92/bun2nix/lockfile-v2-v3";
    bun2nix.inputs.nixpkgs.follows = "nixpkgs";
    flake-utils.url = "github:numtide/flake-utils";
    nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
  };

  outputs = {
    bun2nix,
    flake-utils,
    nixpkgs,
    ...
  }:
    flake-utils.lib.eachDefaultSystem (
      system: let
        pkgs = import nixpkgs {inherit system;};
        bun2nix' = bun2nix.packages.${system}.default;
      in {
        # The action bundles, built from src/ like `bun run build`. CI
        # compares them with the committed dist/ (check-dist workflow).
        packages.default = pkgs.stdenvNoCC.mkDerivation {
          name = "setup-nix-cache-dist";
          src = ./.;
          nativeBuildInputs = [bun2nix'.hook];
          bunDeps = bun2nix'.fetchBunDeps {bunNix = ./bun.nix;};
          # Hoisted, like a local `bun install`, so the bundles match.
          bunInstallFlags = ["--frozen-lockfile" "--linker=hoisted"];
          dontRunLifecycleScripts = true;
          # Straight into $out: the committed dist/ never ends up in it.
          buildPhase = "bun run build --outdir=$out";
          dontInstall = true;
        };

        devShells.default = pkgs.mkShell {
          packages = with pkgs; [
            act
            actionlint
            alejandra
            bun
            # Regenerates bun.nix (package.json postinstall).
            bun2nix'
            curl
            nodejs_24
            process-compose
            renovate
            rustfs
            shellcheck
          ];
        };
        formatter = pkgs.alejandra;

        checks = pkgs.lib.optionalAttrs pkgs.stdenv.hostPlatform.isLinux {
          multi-user = pkgs.testers.runNixOSTest (import ./tests/vm/multi-user.nix {
            inherit pkgs;
            # The action as the runner sees it: bundles plus package.json
            # ("type": "module").
            action = pkgs.runCommand "setup-nix-cache-action" {} ''
              mkdir $out
              cp -r ${./dist} $out/dist
              cp ${./package.json} $out/package.json
            '';
          });
        };
      }
    );
}
