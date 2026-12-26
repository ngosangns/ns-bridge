import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getKiroIdeCredentials, getKiroIdeCredentialsAllowExpired } from "../../../src/vendors/kiro/kiro-ide.js";

const cacheDir = join(process.env.HOME!, ".aws", "sso", "cache");
const tokenPath = join(cacheDir, "kiro-auth-token.json");

afterEach(() => {
  rmSync(join(process.env.HOME!, ".aws"), { recursive: true, force: true });
});

function writeToken(overrides: Record<string, unknown> = {}) {
  mkdirSync(cacheDir, { recursive: true });
  writeFileSync(
    tokenPath,
    JSON.stringify({
      accessToken: "ide-access",
      refreshToken: "ide-refresh",
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      region: " EU-central-1 ",
      clientIdHash: "hash1",
      ...overrides,
    }),
  );
}

describe("Kiro IDE token file", () => {
  it("returns undefined when the cache file is missing or malformed", () => {
    expect(getKiroIdeCredentials()).toBeUndefined();
    expect(getKiroIdeCredentialsAllowExpired()).toBeUndefined();
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(tokenPath, "{broken");
    expect(getKiroIdeCredentialsAllowExpired()).toBeUndefined();
    writeFileSync(tokenPath, JSON.stringify({ accessToken: "a" }));
    expect(getKiroIdeCredentialsAllowExpired()).toBeUndefined();
    writeFileSync(tokenPath, JSON.stringify({ accessToken: 5, refreshToken: "r", expiresAt: "2099-01-01T00:00:00Z" }));
    expect(getKiroIdeCredentialsAllowExpired()).toBeUndefined();
    writeFileSync(tokenPath, JSON.stringify({ accessToken: "a", refreshToken: "r", expiresAt: "not-a-date" }));
    expect(getKiroIdeCredentialsAllowExpired()).toBeUndefined();
    writeFileSync(tokenPath, JSON.stringify({ accessToken: "", refreshToken: "r" }));
    expect(getKiroIdeCredentialsAllowExpired()).toBeUndefined();
  });

  it("reads a fresh token and its OIDC client registration", () => {
    writeToken();
    writeFileSync(
      join(cacheDir, "hash1.json"),
      JSON.stringify({ clientId: "cid", clientSecret: "csec", expiresAt: "ignored" }),
    );
    const creds = getKiroIdeCredentials();
    expect(creds).toMatchObject({
      access: "ide-access",
      refresh: "ide-refresh|cid|csec|idc",
      clientId: "cid",
      clientSecret: "csec",
      region: "eu-central-1",
      authMethod: "idc",
    });
    expect(creds!.expires).toBeLessThanOrEqual(Date.now() + 3600_000);
    expect(creds!.expires).toBeGreaterThan(Date.now() + 3400_000);
  });

  it("defaults the region, tolerates bad registration and hides expired tokens unless allowed", () => {
    writeToken({ region: undefined, clientIdHash: "missing-hash" });
    expect(getKiroIdeCredentials()?.region).toBe("us-east-1");
    expect(getKiroIdeCredentials()?.clientId).toBe("");
    expect(getKiroIdeCredentials()?.refresh).toBe("ide-refresh|||idc");
    writeToken({ clientIdHash: "bad-hash" });
    writeFileSync(join(cacheDir, "bad-hash.json"), "{not json");
    expect(getKiroIdeCredentials()?.clientId).toBe("");
    writeFileSync(join(cacheDir, "bad-hash.json"), JSON.stringify({ clientId: 5 }));
    const noClient = getKiroIdeCredentials();
    expect(noClient?.clientId).toBe("");
    expect(noClient?.clientSecret).toBe("");

    writeToken({ expiresAt: new Date(Date.now() - 10_000).toISOString() });
    expect(getKiroIdeCredentials()).toBeUndefined();
    const expired = getKiroIdeCredentialsAllowExpired();
    expect(expired?.access).toBe("ide-access");
    expect(expired?.expires).toBeLessThan(Date.now());
    writeToken({ expiresAt: new Date(Date.now() + 60_000).toISOString() });
    expect(getKiroIdeCredentials()).toBeUndefined();
    expect(getKiroIdeCredentialsAllowExpired()?.access).toBe("ide-access");
  });
});
