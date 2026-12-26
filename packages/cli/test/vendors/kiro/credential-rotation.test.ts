import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getKiroCliCredentials: vi.fn(),
  getKiroCliCredentialsAllowExpired: vi.fn(),
  refreshViaKiroCli: vi.fn(),
  invalidateKiroProfileArn: vi.fn(),
  resolveKiroProfileArn: vi.fn(),
}));

vi.mock("../../../src/vendors/kiro/kiro-cli.js", () => ({
  getKiroCliCredentials: mocks.getKiroCliCredentials,
  getKiroCliCredentialsAllowExpired: mocks.getKiroCliCredentialsAllowExpired,
  refreshViaKiroCli: mocks.refreshViaKiroCli,
}));

vi.mock("../../../src/vendors/kiro/management.js", () => ({
  invalidateKiroProfileArn: mocks.invalidateKiroProfileArn,
  resolveKiroProfileArn: mocks.resolveKiroProfileArn,
}));

import {
  pinProfileArnForTests,
  resolveInitialProfileArn,
  resolveRotatedProfileArn,
  rotateRejectedKiroCredential,
} from "../../../src/vendors/kiro/credential-rotation.js";

const auth = { accessToken: "current-access", region: "us-east-1" };
const cred = (access: string, extra: Record<string, unknown> = {}) => ({
  access,
  refresh: `refresh-${access}|idc`,
  expires: Date.now() + 60_000,
  clientId: "",
  clientSecret: "",
  region: "us-east-1",
  authMethod: "desktop" as const,
  ...extra,
});

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
  pinProfileArnForTests(undefined);
  mocks.resolveKiroProfileArn.mockImplementation(async (_auth, carried?: string) => carried ?? "resolved-arn");
});

describe("Kiro credential rotation policy", () => {
  it("uses a store token another process already rotated before forcing a refresh", async () => {
    mocks.getKiroCliCredentials.mockReturnValue(cred("new-access", { profileArn: "rotated-arn" }));
    await expect(rotateRejectedKiroCredential("old-access")).resolves.toEqual({
      accessToken: "new-access",
      profileArn: "rotated-arn",
      source: "store",
    });
    expect(mocks.refreshViaKiroCli).not.toHaveBeenCalled();
  });

  it("refreshes through kiro-cli when the store still holds the rejected token", async () => {
    mocks.getKiroCliCredentials.mockReturnValue(cred("old-access"));
    mocks.refreshViaKiroCli.mockResolvedValue(cred("refreshed", { profileArn: "p2" }));
    await expect(rotateRejectedKiroCredential("old-access")).resolves.toEqual({
      accessToken: "refreshed",
      profileArn: "p2",
      source: "kiro-cli",
    });
    mocks.getKiroCliCredentials.mockReturnValue(undefined);
    mocks.refreshViaKiroCli.mockResolvedValue(undefined);
    await expect(rotateRejectedKiroCredential("old-access")).resolves.toEqual({
      accessToken: "old-access",
      source: "unchanged",
    });
    mocks.refreshViaKiroCli.mockResolvedValue({ access: "", profileArn: "p" });
    await expect(rotateRejectedKiroCredential("old-access")).resolves.toEqual({
      accessToken: "old-access",
      source: "unchanged",
    });
  });

  it("resolves the initial profile from hint, matching store, then discovery", async () => {
    mocks.getKiroCliCredentials.mockReturnValue(cred("other-access", { profileArn: "store-arn" }));
    await expect(resolveInitialProfileArn(auth, "hint-arn")).resolves.toBe("hint-arn");
    await expect(resolveInitialProfileArn(auth, undefined)).resolves.toBe("resolved-arn");
    expect(mocks.resolveKiroProfileArn).toHaveBeenLastCalledWith(auth, undefined);

    mocks.getKiroCliCredentials.mockReturnValue(cred("current-access", { profileArn: "matched-arn" }));
    await expect(resolveInitialProfileArn(auth, undefined)).resolves.toBe("matched-arn");

    mocks.getKiroCliCredentials.mockReturnValue(undefined);
    mocks.getKiroCliCredentialsAllowExpired.mockReturnValue(cred("current-access", { profileArn: "expired-arn" }));
    await expect(resolveInitialProfileArn(auth, undefined)).resolves.toBe("expired-arn");

    mocks.getKiroCliCredentials.mockReturnValue(undefined);
    mocks.getKiroCliCredentialsAllowExpired.mockReturnValue(undefined);
    pinProfileArnForTests("pinned-arn");
    await expect(resolveInitialProfileArn(auth, undefined)).resolves.toBe("pinned-arn");
    await expect(resolveInitialProfileArn(auth, "carried-arn")).resolves.toBe("carried-arn");
    pinProfileArnForTests(undefined);
  });

  it("keeps a rejected profile only for desktop-to-desktop rotations, otherwise discovers afresh", async () => {
    const rotated = { accessToken: "replacement", profileArn: "rotated-arn", source: "kiro-cli" as const };
    await expect(resolveRotatedProfileArn(auth, "rejected", "old-arn", rotated)).resolves.toBe("rotated-arn");
    expect(mocks.invalidateKiroProfileArn).toHaveBeenCalledWith({ accessToken: "rejected", region: "us-east-1" });

    // Fresh store holds rejected; stale store holds replacement -> both desktop logins.
    mocks.getKiroCliCredentials.mockReturnValue(cred("rejected"));
    mocks.getKiroCliCredentialsAllowExpired.mockReturnValue(cred("replacement"));
    mocks.resolveKiroProfileArn.mockClear();
    await expect(
      resolveRotatedProfileArn(auth, "rejected", "old-arn", { accessToken: "replacement", source: "store" }),
    ).resolves.toBe("old-arn");
    expect(mocks.resolveKiroProfileArn).toHaveBeenCalledWith(auth, "old-arn");

    // Unchanged means no rotation happened; do not keep the rejected profile.
    mocks.resolveKiroProfileArn.mockClear();
    await expect(
      resolveRotatedProfileArn(auth, "rejected", "old-arn", { accessToken: "rejected", source: "unchanged" }),
    ).resolves.toBe("resolved-arn");
    expect(mocks.resolveKiroProfileArn).toHaveBeenCalledWith(auth, undefined);

    // Replacement is not a desktop credential (e.g. IDC or missing) -> discover afresh.
    mocks.getKiroCliCredentials.mockReturnValue(cred("rejected"));
    mocks.getKiroCliCredentialsAllowExpired.mockReturnValue(cred("replacement", { authMethod: "idc" }));
    mocks.resolveKiroProfileArn.mockClear();
    await expect(
      resolveRotatedProfileArn(auth, "rejected", "old-arn", { accessToken: "replacement", source: "kiro-cli" }),
    ).resolves.toBe("resolved-arn");
    expect(mocks.resolveKiroProfileArn).toHaveBeenCalledWith(auth, undefined);

    // Rejected token is no longer the store's login -> not same desktop login.
    mocks.getKiroCliCredentials.mockReturnValue(cred("someone-else"));
    mocks.getKiroCliCredentialsAllowExpired.mockReturnValue(cred("replacement"));
    mocks.resolveKiroProfileArn.mockClear();
    await expect(
      resolveRotatedProfileArn(auth, "rejected", "old-arn", { accessToken: "replacement", source: "kiro-cli" }),
    ).resolves.toBe("resolved-arn");
    expect(mocks.resolveKiroProfileArn).toHaveBeenCalledWith(auth, undefined);
  });
});
