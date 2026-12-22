import { describe, expect, it } from "bun:test";
import { resolveCredentials } from "../../src/credentials";

const noInputs = { accessKeyId: "", secretAccessKey: "", sessionToken: "" };
const oidcEnv = {
  AWS_ACCESS_KEY_ID: "ASIAENV",
  AWS_SECRET_ACCESS_KEY: "env-secret",
  AWS_SESSION_TOKEN: "env-token",
};

describe("resolveCredentials", () => {
  it("uses the environment when no input is set", () => {
    expect(resolveCredentials(noInputs, oidcEnv)).toEqual(oidcEnv);
  });

  it("never pairs explicit keys with an inherited session token", () => {
    const inputs = { ...noInputs, accessKeyId: "AK", secretAccessKey: "SK" };
    expect(resolveCredentials(inputs, oidcEnv)).toEqual({
      AWS_ACCESS_KEY_ID: "AK",
      AWS_SECRET_ACCESS_KEY: "SK",
    });
  });

  it("takes the session token from the inputs", () => {
    const inputs = {
      accessKeyId: "AK",
      secretAccessKey: "SK",
      sessionToken: "T",
    };
    expect(resolveCredentials(inputs, oidcEnv)).toEqual({
      AWS_ACCESS_KEY_ID: "AK",
      AWS_SECRET_ACCESS_KEY: "SK",
      AWS_SESSION_TOKEN: "T",
    });
  });

  it("rejects incomplete inputs instead of filling them from the env", () => {
    for (const inputs of [
      { ...noInputs, accessKeyId: "AK" },
      { ...noInputs, secretAccessKey: "SK" },
      { ...noInputs, sessionToken: "T" },
    ]) {
      expect(() => resolveCredentials(inputs, oidcEnv)).toThrow(
        /must be set together/,
      );
    }
  });

  it("returns nothing without inputs or env credentials", () => {
    expect(resolveCredentials(noInputs, { PATH: "/bin" })).toEqual({});
  });
});
