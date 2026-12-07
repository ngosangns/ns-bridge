// ABOUTME: The DSH update service: what the banner's RPC returns and how the check starts.
// ABOUTME: Runs on a real cordis Context; the registry and HOME are replaced.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Context } from "@deepseek-ai/cordis";
import { remoteMethods } from "@deepseek-ai/dsh-typert-protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ns-dsh-update-"));
  vi.resetModules();
  vi.stubEnv("HOME", home);
  vi.stubEnv("CI", "");
  vi.stubEnv("PI_OFFLINE", "");
  vi.stubEnv("NS_BRIDGE_UPDATE_CHECK", "notify");
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

async function mount() {
  const { default: Service } = await import("../../../src/adapters/dsh/update/index.js");
  const ctx = new Context();
  const service = new Service(ctx);
  return { ctx, service, Service };
}

describe("ns-bridge-update service", () => {
  it("exposes getNotice to the gateway and reports no notice for an unbundled run", async () => {
    const { service } = await mount();
    expect(remoteMethods(service).some((marker) => marker.method === "getNotice")).toBe(true);
    expect(service.getNotice()).toEqual({ schemaVersion: 1, notice: null });
  });

  it("serves the notice the background check found, and keeps serving it", async () => {
    vi.stubGlobal("__NS_BRIDGE_VERSION__", "1.0.0");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ version: "9.9.9" }), { status: 200 })),
    );
    const { service } = await mount();
    await vi.waitFor(() => expect(service.getNotice().notice).not.toBeNull());
    const payload = service.getNotice();
    expect(payload.notice).toMatchObject({ kind: "available", version: "9.9.9", level: "info" });
    expect(payload.notice?.message).toContain("restart DSH");
    expect(service.getNotice()).toEqual(payload);
  });
});
