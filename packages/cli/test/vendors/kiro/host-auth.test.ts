import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  resolveKiroCredentials: vi.fn(),
  loginKiroWithApiKey: vi.fn(),
}));

vi.mock("../../../src/vendors/kiro/oauth.js", () => ({
  resolveKiroCredentials: mocks.resolveKiroCredentials,
  loginKiroWithApiKey: mocks.loginKiroWithApiKey,
  isApiKey: (value: string) => value.startsWith("ksk_"),
}));

import {
  KIRO_NO_SESSION_MESSAGE,
  loginKiroFromSession,
  resolveKiroRequestCredentials,
} from "../../../src/vendors/kiro/host-auth.js";

const stored = {
  access: "stored-access",
  refresh: "stored-refresh",
  expires: Date.now() + 60_000,
  clientId: "",
  clientSecret: "",
  region: "eu-central-1",
  authMethod: "idc" as const,
  profileArn: "arn:profile",
};

beforeEach(() => {
  mocks.resolveKiroCredentials.mockReset();
  mocks.loginKiroWithApiKey.mockReset();
});

describe("Kiro host login", () => {
  it("reuses an existing session without prompting", async () => {
    const progress: string[] = [];
    mocks.resolveKiroCredentials.mockResolvedValue(stored);
    const result = await loginKiroFromSession({
      onProgress: (message) => progress.push(message),
      onPrompt: async () => {
        throw new Error("should not prompt");
      },
    });
    expect(result).toBe(stored);
    expect(progress).toEqual(["Looking for an existing Kiro session…", "Using the idc session from kiro-cli."]);
  });

  it("prompts for an API key when there is no session and validates input", async () => {
    mocks.resolveKiroCredentials.mockResolvedValue(undefined);
    await expect(loginKiroFromSession({})).rejects.toThrow(KIRO_NO_SESSION_MESSAGE);
    const noKey = vi.fn(async () => "   ");
    await expect(loginKiroFromSession({ onPrompt: noKey })).rejects.toThrow(KIRO_NO_SESSION_MESSAGE);
    expect(noKey).toHaveBeenCalledWith({
      message: KIRO_NO_SESSION_MESSAGE,
      placeholder: "ksk_…",
      allowEmpty: true,
      secret: true,
    });
    const apiCreds = { ...stored, access: "ksk_key", authMethod: "apikey" as const };
    mocks.loginKiroWithApiKey.mockResolvedValue(apiCreds);
    const progress: string[] = [];
    const result = await loginKiroFromSession({
      onProgress: (message) => progress.push(message),
      onPrompt: async () => "  ksk_key  ",
    });
    expect(result).toBe(apiCreds);
    expect(mocks.loginKiroWithApiKey).toHaveBeenCalledWith("ksk_key", expect.any(Function));
    progress.push("callback-call");
    const cb = mocks.loginKiroWithApiKey.mock.calls[0]![1] as (message: string) => void;
    cb("done");
    expect(progress).toContain("done");
  });
});

describe("Kiro request credential choice", () => {
  it("trusts a host key only when it looks like a Kiro key or matches the store", async () => {
    mocks.resolveKiroCredentials.mockResolvedValue(stored);
    expect(await resolveKiroRequestCredentials(undefined)).toEqual({
      accessToken: "stored-access",
      region: "eu-central-1",
      profileArn: "arn:profile",
    });
    expect(await resolveKiroRequestCredentials("ksk_host")).toEqual({
      accessToken: "ksk_host",
      region: "eu-central-1",
      profileArn: "arn:profile",
    });
    expect(await resolveKiroRequestCredentials("stored-access")).toEqual({
      accessToken: "stored-access",
      region: "eu-central-1",
      profileArn: "arn:profile",
    });
    expect(await resolveKiroRequestCredentials("$KIRO_API_KEY")).toEqual({
      accessToken: "stored-access",
      region: "eu-central-1",
      profileArn: "arn:profile",
    });
  });

  it("uses the host key when no store exists and fails clearly when neither is present", async () => {
    mocks.resolveKiroCredentials.mockResolvedValue(undefined);
    expect(await resolveKiroRequestCredentials("host-key")).toEqual({
      accessToken: "host-key",
      region: "us-east-1",
    });
    await expect(resolveKiroRequestCredentials(undefined)).rejects.toThrow(/Kiro credentials not set/);
    mocks.resolveKiroCredentials.mockResolvedValue({ ...stored, profileArn: undefined });
    expect(await resolveKiroRequestCredentials(undefined)).toEqual({
      accessToken: "stored-access",
      region: "eu-central-1",
    });
  });
});
