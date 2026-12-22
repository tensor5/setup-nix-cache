/**
 * Nix signing keys are `name:base64(key)`. A secret key holds the 64-byte
 * ed25519 secret (32-byte seed followed by the 32-byte public key), so the
 * public key is the same name with the last 32 bytes.
 */
export function publicKeyFromSecret(secret: string): string {
  const trimmed = secret.trim();
  const separator = trimmed.indexOf(":");
  const name = trimmed.slice(0, separator);
  const encoded = trimmed.slice(separator + 1);
  if (separator <= 0 || /\s/.test(name) || encoded === "") {
    throw new Error(
      "private-key is not a Nix signing key (expected name:base64, as printed by `nix key generate-secret`)",
    );
  }
  const raw = /^[A-Za-z0-9+/]+={0,2}$/.test(encoded)
    ? Buffer.from(encoded, "base64")
    : Buffer.alloc(0);
  if (raw.length !== 64) {
    throw new Error(
      "private-key is not a Nix secret key (the base64 part must decode to 64 bytes; did you pass the public key?)",
    );
  }
  return `${name}:${raw.subarray(32).toString("base64")}`;
}
