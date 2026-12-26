import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { devinModels } from "../../../src/vendors/devin/index.js";
import { KIRO_MANAGEMENT_CACHE_PATH } from "../../../src/vendors/kiro/index.js";

const child = vi.hoisted(() => ({
  execFile: vi.fn(),
  execFileSync: vi.fn(),
  execSync: vi.fn(),
  spawn: vi.fn(),
  spawnSync: vi.fn(),
}));

vi.mock("node:child_process", async () => {
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  const wrap = (name: keyof typeof child) => {
    child[name].mockImplementation((...args: unknown[]) => (actual[name] as (...inner: unknown[]) => unknown)(...args));
  };
  wrap("execFile");
  wrap("execFileSync");
  wrap("execSync");
  wrap("spawn");
  wrap("spawnSync");
  return { ...actual, ...child };
});

vi.mock("../../../src/vendors/kiro/index.js", async () => {
  const actual = await vi.importActual<typeof import("../../../src/vendors/kiro/index.js")>(
    "../../../src/vendors/kiro/index.js",
  );
  return {
    ...actual,
    // A credential refresh is the startup wait. These must not be awaited
    // while the host is still loading the extension.
    resolveKiroCredentials: () => new Promise(() => {}),
    updateKiroModelsCache: () => new Promise(() => {}),
  };
});

import { registerArnictProvider } from "../../../src/adapters/pi/arnict/register.js";
import { registerDevinProvider } from "../../../src/adapters/pi/devin/register.js";
import { registerGrokProvider } from "../../../src/adapters/pi/grok/register.js";
import { registerKiroProvider } from "../../../src/adapters/pi/kiro/register.js";
import { registerQoderProvider } from "../../../src/adapters/pi/qoder/register.js";
import { resetDefaultCatalogCache } from "../../../src/adapters/pi/shared/catalog-cache.js";

const envKeys = [
  "KIRO_API_KEY",
  "DEVIN_API_KEY",
  "DEVIN_SESSION_TOKEN",
  "WINDSURF_API_KEY",
  "GROK_BIN",
  "NS_DEVIN_MODEL_CACHE",
  "NS_BRIDGE_BACKGROUND_REFRESH",
  "ARNICT_API_KEY",
] as const;
const saved: Record<string, string | undefined> = {};

afterEach(() => {
  vi.unstubAllGlobals();
  for (const key of envKeys) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

function rememberEnv(): void {
  for (const key of envKeys) saved[key] = process.env[key];
}

function expectNoBlockingSpawn(): void {
  expect(child.execFileSync).not.toHaveBeenCalled();
  expect(child.execSync).not.toHaveBeenCalled();
  expect(child.spawn).not.toHaveBeenCalled();
  expect(child.spawnSync).not.toHaveBeenCalled();
}

async function finishes(work: Promise<unknown> | undefined, ms = 400): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`still waiting after ${ms}ms`)), ms);
  });
  try {
    await Promise.race([work, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

describe("catalog refresh does not block host startup", () => {
  beforeEach(() => {
    child.execFile.mockClear();
    child.execFileSync.mockClear();
    child.execSync.mockClear();
    child.spawn.mockClear();
    child.spawnSync.mockClear();
    rmSync(KIRO_MANAGEMENT_CACHE_PATH, { force: true });
    rmSync(join(homedir(), ".pi", "agent", "cache", "ns-pi-provider"), { recursive: true, force: true });
    resetDefaultCatalogCache();
  });

  it("registers Kiro from disk while credential refresh is still pending", async () => {
    rememberEnv();
    process.env.KIRO_API_KEY = "ksk_test";
    const handlers: Array<() => unknown> = [];
    const api = {
      registerProvider: vi.fn(),
      on: vi.fn((event: string, handler: () => unknown) => {
        if (event === "session_start") handlers.push(handler);
      }),
    };

    await finishes(registerKiroProvider(api as never));
    expect(api.registerProvider).toHaveBeenCalledTimes(1);
    const config = api.registerProvider.mock.calls.at(-1)?.[1] as {
      models: unknown[];
      fetchDynamicModels: () => Promise<unknown>;
    };
    expect(config.models.length).toBeGreaterThan(0);
    await finishes(Promise.resolve(config.fetchDynamicModels()));
    await expect(config.fetchDynamicModels()).resolves.toBeNull();
    await finishes(Promise.resolve(handlers[0]?.()));
    expect(api.registerProvider).toHaveBeenCalledTimes(1);
    expect(child.execFile).not.toHaveBeenCalled();
    expectNoBlockingSpawn();
  });

  it("registers Devin from the seed while discovery is still pending", async () => {
    rememberEnv();
    process.env.DEVIN_API_KEY = "tok";
    vi.stubGlobal("fetch", () => new Promise(() => {}));
    const handlers: Array<(event: unknown, ctx: unknown) => unknown> = [];
    const api = {
      registerProvider: vi.fn(),
      registerCommand: vi.fn(),
      on: vi.fn((event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
        if (event === "session_start") handlers.push(handler);
      }),
    };

    await finishes(registerDevinProvider(api as never));
    expect(api.registerProvider).toHaveBeenCalledTimes(1);
    const config = api.registerProvider.mock.calls[0]?.[1] as { models: { id: string }[] };
    expect(config.models.map((model) => model.id)).toContain("swe-1-6");
    await finishes(
      Promise.resolve(handlers[0]?.({}, { modelRegistry: { getApiKeyForProvider: () => new Promise(() => {}) } })),
    );
    expect(api.registerProvider).toHaveBeenCalledTimes(1);
    expect(child.execFile).not.toHaveBeenCalled();
    expectNoBlockingSpawn();
  });

  it("does not hand OMP an empty Devin catalog from a fresh cache", async () => {
    rememberEnv();
    const dir = mkdtempSync(join(tmpdir(), "ns-pi-devin-cache-"));
    process.env.NS_DEVIN_MODEL_CACHE = join(dir, "models.json");
    const empty = { fetchedAt: Date.now(), models: [] };
    writeFileSync(process.env.NS_DEVIN_MODEL_CACHE, JSON.stringify(empty));
    const api = { registerProvider: vi.fn(), registerCommand: vi.fn(), on: vi.fn() };
    await finishes(registerDevinProvider(api as never));
    const fetchDynamicModels = api.registerProvider.mock.calls[0]?.[1].fetchDynamicModels as () => Promise<unknown>;
    await expect(fetchDynamicModels()).resolves.toBeNull();

    const fromDisk = { ...devinModels[0], id: "from-disk-only", name: "From disk" };
    writeFileSync(process.env.NS_DEVIN_MODEL_CACHE, JSON.stringify({ fetchedAt: Date.now(), models: [fromDisk] }));
    const latest = (await fetchDynamicModels()) as { id: string }[];
    expect(latest).not.toEqual([]);
    expect(latest.map((model) => model.id)).toContain("from-disk-only");

    // Older than the 24h TTL. OMP still needs the array. Null throws on `.length`.
    writeFileSync(
      process.env.NS_DEVIN_MODEL_CACHE,
      JSON.stringify({ fetchedAt: Date.now() - 25 * 60 * 60 * 1000, models: [fromDisk] }),
    );
    const stale = (await fetchDynamicModels()) as { id: string }[] | null;
    expect(stale).not.toBeNull();
    expect(stale?.map((model) => model.id)).toContain("from-disk-only");
    expect(child.execFile).not.toHaveBeenCalled();
    expectNoBlockingSpawn();
  });

  it("returns a stale Kiro disk catalog and null when that file is missing", async () => {
    rememberEnv();
    process.env.KIRO_API_KEY = "ksk_test";
    const api = { registerProvider: vi.fn(), registerCommand: vi.fn(), on: vi.fn() };
    await finishes(registerKiroProvider(api as never));
    const fetchDynamicModels = api.registerProvider.mock.calls.at(-1)?.[1].fetchDynamicModels as () => Promise<unknown>;
    await expect(fetchDynamicModels()).resolves.toBeNull();

    const model = {
      id: "disk-only-kiro",
      kiroModelId: "disk-only-kiro",
      name: "Disk only",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 200_000,
      maxTokens: 8192,
    };
    writeFileSync(
      KIRO_MANAGEMENT_CACHE_PATH,
      JSON.stringify({
        version: 1,
        source: "ns-kiro-provider-management",
        regions: {
          "us-east-1": {
            region: "us-east-1",
            fetchedAt: Date.now() - 2 * 60 * 60 * 1000,
            models: [model],
          },
        },
      }),
    );
    const latest = (await fetchDynamicModels()) as { id: string }[] | null;
    expect(Array.isArray(latest)).toBe(true);
    expect(latest?.map((row) => row.id)).toEqual(["disk-only-kiro"]);
    expect(child.execFile).not.toHaveBeenCalled();
    expectNoBlockingSpawn();
  });

  it.each([
    ["qoder", registerQoderProvider],
    ["grok", registerGrokProvider],
    ["arnict", registerArnictProvider],
  ] as const)("returns a stale %s disk catalog and null when that file is missing", async (providerId, register) => {
    rememberEnv();
    if (providerId === "arnict") process.env.ARNICT_API_KEY = "test-key";
    resetDefaultCatalogCache();
    const api = { registerProvider: vi.fn(), registerCommand: vi.fn(), on: vi.fn() };
    await finishes(register(api as never));
    const fetchDynamicModels = api.registerProvider.mock.calls.at(-1)?.[1].fetchDynamicModels as () => Promise<unknown>;
    await expect(fetchDynamicModels()).resolves.toBeNull();

    const dir = join(homedir(), ".pi", "agent", "cache", "ns-pi-provider");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, `${providerId}.models.json`),
      JSON.stringify({
        version: "1",
        fetchedAt: Date.now() - 20 * 60 * 1000,
        models: [
          {
            id: `stale-${providerId}`,
            name: `Stale ${providerId}`,
            api: "test",
            provider: providerId,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 200_000,
            maxTokens: 8192,
          },
        ],
      }),
    );
    resetDefaultCatalogCache();
    const latest = (await fetchDynamicModels()) as { id: string }[] | null;
    expect(Array.isArray(latest)).toBe(true);
    expect(latest?.map((row) => row.id)).toContain(`stale-${providerId}`);
    expectNoBlockingSpawn();
  });

  it("registers Grok without spawning the CLI model probe", async () => {
    rememberEnv();
    process.env.NS_BRIDGE_BACKGROUND_REFRESH = "1";
    const dir = mkdtempSync(join(tmpdir(), "ns-pi-grok-slow-"));
    const marker = join(dir, "ran");
    const binary = join(dir, "grok");
    writeFileSync(binary, `#!/bin/sh\nsleep 0.2\n: > ${JSON.stringify(marker).slice(1, -1)}\n`, "utf8");
    chmodSync(binary, 0o755);
    process.env.GROK_BIN = binary;

    const api = {
      registerProvider: vi.fn(),
      registerCommand: vi.fn(),
      on: vi.fn(),
    };
    const started = Date.now();
    await registerGrokProvider(api as never);
    expect(Date.now() - started).toBeLessThan(400);
    expect(api.registerProvider).toHaveBeenCalledTimes(1);
    expect(child.execFile).not.toHaveBeenCalled();
    expectNoBlockingSpawn();
    const { existsSync } = await import("node:fs");
    expect(existsSync(marker)).toBe(false);
  });
});
