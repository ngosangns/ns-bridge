import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// `__NS_BRIDGE_VERSION__` is what esbuild bakes into a bundle; an unbundled run has none.
describe("registerUpdateNotice", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ns-update-notice-"));
    vi.resetModules();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    rmSync(dir, { recursive: true, force: true });
  });

  function fakePi() {
    const handlers: Array<(event: unknown, ctx: unknown) => unknown> = [];
    return {
      handlers,
      api: { on: (_event: string, fn: (event: unknown, ctx: unknown) => unknown) => handlers.push(fn) },
    };
  }

  it("subscribes nothing in an unbundled run", async () => {
    const { registerUpdateNotice } = await import("../../../src/host-update.js");
    const { api, handlers } = fakePi();
    registerUpdateNotice(api, "Pi");
    expect(handlers).toHaveLength(0);
  });

  it("notifies through ctx.ui when a newer version is published", async () => {
    vi.stubGlobal("__NS_BRIDGE_VERSION__", "1.0.0");
    vi.stubEnv("HOME", dir);
    vi.stubEnv("CI", "");
    vi.stubEnv("PI_OFFLINE", "");
    vi.stubEnv("NS_BRIDGE_UPDATE_CHECK", "notify");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ version: "9.9.9" }), { status: 200 })),
    );
    const { registerUpdateNotice } = await import("../../../src/host-update.js");
    const { api, handlers } = fakePi();
    registerUpdateNotice(api, "Pi");
    expect(handlers).toHaveLength(1);

    const notify = vi.fn();
    await handlers[0]?.({ type: "session_start" }, { hasUI: true, ui: { notify } });
    await vi.waitFor(() => expect(notify).toHaveBeenCalledOnce());
    expect(notify.mock.calls[0]?.[0]).toContain("9.9.9");
    expect(notify.mock.calls[0]?.[1]).toBe("info");
  });

  it("stays silent without a UI", async () => {
    vi.stubGlobal("__NS_BRIDGE_VERSION__", "1.0.0");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { registerUpdateNotice } = await import("../../../src/host-update.js");
    const { api, handlers } = fakePi();
    registerUpdateNotice(api, "Pi");
    await handlers[0]?.({}, { hasUI: false });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
