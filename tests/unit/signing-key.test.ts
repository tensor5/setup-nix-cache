import { describe, expect, it } from "bun:test";
import { publicKeyFromSecret } from "../../src/signing-key";

// Throwaway pair generated with `nix key generate-secret` and
// `nix key convert-secret-to-public` (Nix 2.35).
const SECRET =
  "test-cache:4qMMf0qBmM/vDqgF44gYn6YF2mlxiECC9jadkTEybpLjtJ6ya3Fcm2sc135r7rsrULiVOGo2K0vto6XMafxdbA==";
const PUBLIC = "test-cache:47SesmtxXJtrHNd+a+67K1C4lThqNitL7aOlzGn8XWw=";

describe("publicKeyFromSecret", () => {
  it("matches nix key convert-secret-to-public", () => {
    expect(publicKeyFromSecret(SECRET)).toBe(PUBLIC);
    expect(publicKeyFromSecret(`\n  ${SECRET}\n`)).toBe(PUBLIC);
  });

  it("rejects values that are not Nix secret keys", () => {
    const invalid = [
      "",
      "no-separator",
      ":c2VjcmV0",
      "bad name:" + SECRET.split(":")[1],
      "name:",
      "name:not base64!",
      PUBLIC,
      "-----BEGIN PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEIA==\n-----END PRIVATE KEY-----",
    ];
    for (const value of invalid) {
      expect(() => publicKeyFromSecret(value)).toThrow(/private-key/);
    }
  });

  it("never echoes the key in error messages", () => {
    const leaked = `cache:${Buffer.alloc(40, 7).toString("base64")}`;
    try {
      publicKeyFromSecret(leaked);
      throw new Error("expected a failure");
    } catch (error) {
      expect(String(error)).not.toContain(leaked.split(":")[1]);
    }
  });
});
