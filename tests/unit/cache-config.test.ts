import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  nixConf,
  nixUserConfFiles,
  parseStoreInfo,
  s3CacheUrl,
  shellQuote,
  systemdEnvFile,
} from "../../src/cache-config";

describe("s3CacheUrl", () => {
  it("uses region by default and endpoint when given", () => {
    expect(s3CacheUrl({ bucket: "b" })).toBe("s3://b/store?region=us-east-1");
    expect(s3CacheUrl({ bucket: "b", region: "eu-west-1" })).toBe(
      "s3://b/store?region=eu-west-1",
    );
    const url = new URL(
      s3CacheUrl({ bucket: "b", endpoint: "http://127.0.0.1:9000" }),
    );
    expect(url.searchParams.get("endpoint")).toBe("http://127.0.0.1:9000");
    expect(url.searchParams.has("region")).toBe(false);
  });

  it("keeps an explicit region next to the endpoint", () => {
    const url = new URL(
      s3CacheUrl({
        bucket: "b",
        region: "garage",
        endpoint: "http://127.0.0.1:3900",
      }),
    );
    expect([...url.searchParams.keys()]).toEqual(["endpoint", "region"]);
    expect(url.searchParams.get("region")).toBe("garage");
  });

  it("round-trips special characters in query values", () => {
    const endpoint = "http://host:9000/a b?x=1&y=2#frag";
    const secretKey = "/tmp/my dir/k&ey=1?#.pem";
    const url = new URL(
      s3CacheUrl({
        bucket: "b",
        endpoint,
        extraParams: { "secret-key": secretKey, compression: "zstd" },
      }),
    );
    expect(url.hash).toBe("");
    expect([...url.searchParams.keys()]).toEqual([
      "endpoint",
      "secret-key",
      "compression",
    ]);
    expect(url.searchParams.get("endpoint")).toBe(endpoint);
    expect(url.searchParams.get("secret-key")).toBe(secretKey);
    expect(url.searchParams.get("compression")).toBe("zstd");
  });
});

describe("nixConf", () => {
  it("registers the substituter, its key and the hook", () => {
    const substituter = s3CacheUrl({
      bucket: "b",
      endpoint: "http://127.0.0.1:9000",
    });
    const conf = nixConf({
      substituter,
      publicKey: "c:KEY=",
      postBuildHook: "/tmp/state/post-build-hook.sh",
    });
    expect(conf.split("\n")).toEqual([
      `extra-substituters = ${substituter}`,
      "extra-trusted-public-keys = c:KEY=",
      "post-build-hook = /tmp/state/post-build-hook.sh",
      "",
    ]);
  });
});

describe("nixUserConfFiles", () => {
  it("keeps Nix's default user files after ours", () => {
    expect(nixUserConfFiles("/s/nix.conf", {}, "/home/u")).toBe(
      "/s/nix.conf:/home/u/.config/nix/nix.conf:/etc/xdg/nix/nix.conf",
    );
  });

  it("follows the XDG variables", () => {
    const env = { XDG_CONFIG_HOME: "/cfg", XDG_CONFIG_DIRS: "/a:/b" };
    expect(nixUserConfFiles("/s/nix.conf", env, "/home/u")).toBe(
      "/s/nix.conf:/cfg/nix/nix.conf:/a/nix/nix.conf:/b/nix/nix.conf",
    );
  });

  it("prepends to an existing NIX_USER_CONF_FILES", () => {
    const env = { NIX_USER_CONF_FILES: "/x.conf:/y.conf" };
    expect(nixUserConfFiles("/s/nix.conf", env, "/home/u")).toBe(
      "/s/nix.conf:/x.conf:/y.conf",
    );
  });
});

describe("systemdEnvFile", () => {
  it("quotes values and escapes backslashes and double quotes", () => {
    expect(
      systemdEnvFile({
        AWS_ACCESS_KEY_ID: "AKIA123",
        AWS_SECRET_ACCESS_KEY: 'a/b+c"d\\e $HOME',
      }),
    ).toBe(
      'AWS_ACCESS_KEY_ID="AKIA123"\nAWS_SECRET_ACCESS_KEY="a/b+c\\"d\\\\e $HOME"\n',
    );
  });

  it("rejects newlines and invalid names without echoing the value", () => {
    expect(() => systemdEnvFile({ TOKEN: "se\ncret" })).toThrow(
      /^TOKEN must not contain newlines$/,
    );
    expect(() => systemdEnvFile({ "BAD-NAME": "x" })).toThrow(/BAD-NAME/);
  });
});

describe("parseStoreInfo", () => {
  it("detects a daemon store and the trust level", () => {
    const info = (json: object) => parseStoreInfo(JSON.stringify(json));
    expect(info({ url: "daemon", trusted: false })).toEqual({
      daemon: true,
      trusted: false,
    });
    expect(info({ url: "daemon", trusted: 1 })).toEqual({
      daemon: true,
      trusted: true,
    });
    expect(info({ url: "local" })).toEqual({ daemon: false, trusted: true });
  });
});

describe("shellQuote", () => {
  it("round-trips adversarial strings through a real shell", () => {
    const values = [
      "a'b",
      "$(touch /tmp/setup-nix-cache-should-not-exist)",
      "`touch /tmp/setup-nix-cache-should-not-exist`",
      "$HOME",
      "line1\nline2",
      "with spaces",
      "back\\slash",
      "'",
      "",
    ];
    for (const value of values) {
      const result = spawnSync(
        "/bin/sh",
        ["-c", `printf %s ${shellQuote(value)}`],
        { encoding: "utf8" },
      );
      expect(result.stdout).toBe(value);
    }
  });
});
