/** The AWS variables that make up one set of credentials. */
export const CREDENTIAL_VARS = [
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
] as const;

export interface CredentialInputs {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
}

type Env = Record<string, string | undefined>;

/**
 * Resolve the credentials as one complete set, never mixing sources: the
 * action inputs when any of them is set, otherwise the environment. Mixing
 * would pair explicit static keys with an inherited AWS_SESSION_TOKEN (e.g.
 * from OIDC), sending that token to a third-party S3 endpoint.
 */
export function resolveCredentials(
  inputs: CredentialInputs,
  env: Env,
): Record<string, string> {
  const { accessKeyId, secretAccessKey, sessionToken } = inputs;
  const fromInputs = accessKeyId || secretAccessKey || sessionToken;
  if (fromInputs && (!accessKeyId || !secretAccessKey)) {
    throw new Error(
      "s3-access-key-id and s3-secret-access-key must be set together (s3-session-token needs both)",
    );
  }
  const values = fromInputs
    ? [accessKeyId, secretAccessKey, sessionToken]
    : CREDENTIAL_VARS.map((name) => env[name] ?? "");
  const credentials: Record<string, string> = {};
  CREDENTIAL_VARS.forEach((name, i) => {
    if (values[i]) credentials[name] = values[i];
  });
  return credentials;
}
