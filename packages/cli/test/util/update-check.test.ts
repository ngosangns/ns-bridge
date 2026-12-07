// ABOUTME: Tests for the update check: what a host is told, how often, and when it installs.
// ABOUTME: Network, disk root, and npm are injected, so nothing here leaves the temp dir.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  checkForUpdate,
  resetUpdateCheckForTests,
  resolveUpdateMode,
  type UpdateCheckOptions,
  type UpdateNotice,
  updatePaths,
} from "../../src/util/update-check.js";

let home: string;
const NOW = 1_800_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ns-update-check-"));
  resetUpdateCheckForTests();
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function harness(overrides: Partial<UpdateCheckOptions> = {}) {
  const notices: UpdateNotice[] = [];
  const fetchLatest = vi.fn(async () => "0.2.0" as string | undefined);
  const install = vi.fn(async () => 0);
  const options: UpdateCheckOptions = {
    running: "0.1.0",
    host: "Pi",
    global: true,
    notify: (notice) => notices.push(notice),
    env: {},
    paths: updatePaths(home),
    now: NOW,
    fetchLatest,
    install,
    ...overrides,
  };
  return { options, notices, fetchLatest, install };
}

describe("notify mode", () => {
  it("announces a newer version and never installs", async () => {
    const { options, notices, install } = harness();
    await checkForUpdate(options);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ kind: "available", version: "0.2.0" });
    expect(notices[0]?.message).toContain("ns-bridge update");
    expect(install).not.toHaveBeenCalled();
  });

  it("stays silent when the registry is not newer", async () => {
    const { options, notices } = harness({ fetchLatest: async () => "0.1.0" });
    await checkForUpdate(options);
    expect(notices).toEqual([]);
  });

  it("asks the registry once a day and announces once a day", async () => {
    const first = harness();
    await checkForUpdate(first.options);
    resetUpdateCheckForTests(); // a new process
    const second = harness({ now: NOW + 60_000 });
    await checkForUpdate(second.options);
    expect(second.fetchLatest).not.toHaveBeenCalled();
    expect(second.notices).toEqual([]);

    resetUpdateCheckForTests();
    const third = harness({ now: NOW + DAY + 1 });
    await checkForUpdate(third.options);
    expect(third.fetchLatest).toHaveBeenCalledOnce();
    expect(third.notices).toHaveLength(1);
  });

  it("tells the user once per process when the host re-fires session_start", async () => {
    const { options, notices } = harness();
    await checkForUpdate(options);
    await checkForUpdate({ ...options, now: NOW + DAY + 1 });
    expect(notices).toHaveLength(1);
  });

  it("keeps working from the last answer when the registry is unreachable", async () => {
    await checkForUpdate(harness().options);
    resetUpdateCheckForTests();
    const offline = harness({ now: NOW + DAY + 1, fetchLatest: async () => undefined });
    await checkForUpdate(offline.options);
    expect(offline.notices[0]).toMatchObject({ kind: "available", version: "0.2.0" });
  });

  it("swallows a throwing lookup", async () => {
    const { options, notices } = harness({
      fetchLatest: async () => {
        throw new Error("boom");
      },
    });
    await expect(checkForUpdate(options)).resolves.toBeUndefined();
    expect(notices).toEqual([]);
  });

  it("asks for a restart when the disk already holds a newer build", async () => {
    const { options, notices, fetchLatest } = harness({ installed: "0.1.5" });
    await checkForUpdate(options);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ kind: "restart", version: "0.1.5" });
    expect(fetchLatest).not.toHaveBeenCalled();
  });
});

describe("mode switches", () => {
  it("does nothing when off, in CI, or offline", async () => {
    for (const env of [
      { NS_BRIDGE_UPDATE_CHECK: "0" },
      { NS_BRIDGE_UPDATE_CHECK: "off" },
      { CI: "1" },
      { PI_OFFLINE: "1" },
    ]) {
      const { options, notices, fetchLatest } = harness({ env });
      await checkForUpdate(options);
      expect(notices).toEqual([]);
      expect(fetchLatest).not.toHaveBeenCalled();
    }
  });

  it("lets an explicit env mode beat CI, and the file set the default", () => {
    const paths = updatePaths(home);
    expect(resolveUpdateMode({}, paths)).toBe("notify");
    mkdirSync(join(home, ".ns-bridge"), { recursive: true });
    writeFileSync(paths.modeFile, JSON.stringify({ mode: "auto" }));
    expect(resolveUpdateMode({}, paths)).toBe("auto");
    expect(resolveUpdateMode({ CI: "1" }, paths)).toBe("off");
    expect(resolveUpdateMode({ CI: "1", NS_BRIDGE_UPDATE_CHECK: "notify" }, paths)).toBe("notify");
  });
});

describe("auto mode", () => {
  const auto = { NS_BRIDGE_UPDATE_CHECK: "auto" };

  it("installs the new version, then asks for a restart", async () => {
    const { options, notices, install } = harness({ env: auto });
    await checkForUpdate(options);
    expect(install).toHaveBeenCalledWith("0.2.0", updatePaths(home).log);
    expect(notices.map((notice) => notice.kind)).toEqual(["installing", "restart"]);
    expect(existsSync(updatePaths(home).lock)).toBe(false);
  });

  it("reports a failed install and does not retry inside the cooldown", async () => {
    const failing = harness({ env: auto, install: vi.fn(async () => 1) });
    await checkForUpdate(failing.options);
    expect(failing.notices.map((notice) => notice.kind)).toEqual(["installing", "failed"]);
    expect(failing.notices[1]?.level).toBe("warning");

    resetUpdateCheckForTests();
    const again = harness({ env: auto, now: NOW + 60 * 60 * 1000 });
    await checkForUpdate({ ...again.options, now: NOW + DAY + 1 });
    expect(again.install).toHaveBeenCalledOnce(); // past the 6 h cooldown
    resetUpdateCheckForTests();
    const soon = harness({ env: auto });
    await checkForUpdate({ ...soon.options, now: NOW + DAY + 2 });
    expect(soon.install).not.toHaveBeenCalled();
    expect(soon.notices[0]?.kind).toBe("available");
  });

  it("falls back to a notice outside a global npm install", async () => {
    const { options, notices, install } = harness({ env: auto, global: false });
    await checkForUpdate(options);
    expect(install).not.toHaveBeenCalled();
    expect(notices[0]?.kind).toBe("available");
  });

  it("lets only one process install at a time", async () => {
    const paths = updatePaths(home);
    mkdirSync(join(home, ".ns-bridge"), { recursive: true });
    writeFileSync(paths.lock, "");
    const { options, notices, install } = harness({ env: auto, now: Date.now() });
    await checkForUpdate(options);
    expect(install).not.toHaveBeenCalled();
    expect(notices).toEqual([]);
    expect(JSON.parse(readFileSync(paths.state, "utf8")).latest).toBe("0.2.0");
  });
});
