import { beforeEach, describe, expect, it, vi } from "vitest";

const child = vi.hoisted(() => ({
  execFile: vi.fn(),
  execFileSync: vi.fn(),
  spawn: vi.fn(),
  spawnSync: vi.fn(),
}));

vi.mock("node:child_process", async () => {
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  const wrap = (name: keyof typeof child) => {
    child[name].mockImplementation((...args: unknown[]) => {
      const impl = actual[name] as (...inner: unknown[]) => unknown;
      // `execFile`'s result arrives through its callback. The real one is last,
      // so hand back the synthetic stdout and let the caller decide the rest.
      const tail = args.at(-1);
      if (name === "execFile" && typeof tail === "function") {
        (tail as (error: null, stdout: string) => void)(null, "grok 0.0.0-test\n");
        return;
      }
      return impl(...args);
    });
  };
  wrap("execFile");
  wrap("execFileSync");
  wrap("spawn");
  wrap("spawnSync");
  return { ...actual, ...child };
});

import { fallbackModels, parseGrokModelsOutput, toProviderModels } from "../../../src/adapters/pi/grok/models.js";
import { refreshGrokModels } from "../../../src/adapters/pi/grok/register.js";
import { CatalogCache } from "../../../src/adapters/pi/shared/catalog-cache.js";
import { ensureCacheCost } from "../../../src/adapters/pi/shared/types.js";

describe("grok models + cache", () => {
  let cache: CatalogCache;
  const memFs = new Map<string, string>();
  let now = 0;

  beforeEach(() => {
    now = 1000;
    memFs.clear();
    child.execFile.mockClear();
    child.execFileSync.mockClear();
    child.spawn.mockClear();
    child.spawnSync.mockClear();
    cache = new CatalogCache({
      cacheDir: "/tmp/ns-pi-grok-cache",
      ttlMs: 10_000,
      now: () => now,
      fs: {
        existsSync: (p) => memFs.has(String(p)),
        readFileSync: (p) => {
          const v = memFs.get(String(p));
          if (!v) throw new Error("ENOENT");
          return v;
        },
        writeFileSync: (p, d) => {
          memFs.set(String(p), String(d));
        },
        mkdirSync: () => undefined,
        renameSync: (a, b) => {
          memFs.set(String(b), memFs.get(String(a)) ?? "");
          memFs.delete(String(a));
        },
      },
    });
  });

  it("parses CLI models output", () => {
    const parsed = parseGrokModelsOutput(`
Available models:
  * grok-4.5 (default)
  * grok-4.6
Default model: grok-4.5
`);
    expect(parsed.map((m) => m.id)).toEqual(expect.arrayContaining(["grok-4.5", "grok-4.6"]));
  });

  it("toProviderModels includes cache cost fields", () => {
    const models = toProviderModels(fallbackModels());
    for (const m of models) {
      const cost = ensureCacheCost(m.cost);
      expect(cost).toHaveProperty("cacheRead");
      expect(cost).toHaveProperty("cacheWrite");
    }
  });

  it("refreshGrokModels caches and hits TTL", async () => {
    const first = await refreshGrokModels({ force: true, binary: undefined, cache });
    expect(first.fromCache).toBe(false);
    expect(first.models.length).toBeGreaterThan(0);
    // costs on provider models
    expect(first.models[0].cost).toMatchObject({
      cacheRead: expect.any(Number),
      cacheWrite: expect.any(Number),
    });

    const second = await refreshGrokModels({ binary: undefined, cache });
    expect(second.fromCache).toBe(true);
    expect(second.source).toBe("cache");

    // The file records where compaction triggers, derived from the fallback
    // window and ceiling: 256k minus the 16,384 held back.
    const written = JSON.parse(memFs.get(cache.pathFor("grok")) ?? "{}") as {
      models: Array<{ id: string; compaction?: { reserveTokens: number; thresholdTokens: number } }>;
    };
    expect(written.models.find((model) => model.id === "grok-4.7")?.compaction).toEqual({
      reserveTokens: 16_384,
      thresholdTokens: 239_616,
    });
  });

  it("serves the fallback on a cache miss when the CLI is not allowed", async () => {
    const refreshed = await refreshGrokModels({ allowCli: false, cache });
    expect(refreshed.source).toBe("fallback");
    expect(refreshed.fromCache).toBe(false);
    expect(refreshed.models.map((model) => model.id)).toEqual(
      expect.arrayContaining(["grok-4.7", "grok-4.7-build-fast", "grok-4.6", "grok-4.5"]),
    );
    expect(memFs.size).toBe(0);
    expect(child.execFile).not.toHaveBeenCalled();
    expect(child.execFileSync).not.toHaveBeenCalled();
    expect(child.spawn).not.toHaveBeenCalled();
    expect(child.spawnSync).not.toHaveBeenCalled();
  });

  it("serves an expired disk catalog without spawning or rewriting it", async () => {
    const planted = {
      version: "grok-cli-v1",
      fetchedAt: now - 60_000,
      models: ["grok-4.7", "grok-4.7-build-fast", "grok-4.6", "grok-4.5"].map((id) => ({
        id,
        name: id,
        api: "grok-cli",
        provider: "grok",
        baseUrl: "grok-cli://local",
        reasoning: true,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 500_000,
        maxTokens: 128_000,
      })),
    };
    memFs.set(cache.pathFor("grok"), JSON.stringify(planted));
    const before = memFs.size;
    const refreshed = await refreshGrokModels({ allowCli: false, cache });
    expect(refreshed.source).toBe("cache");
    expect(refreshed.fromCache).toBe(false);
    expect(refreshed.models.map((model) => model.id)).toEqual(
      expect.arrayContaining(["grok-4.7", "grok-4.7-build-fast", "grok-4.6", "grok-4.5"]),
    );
    expect(memFs.size).toBe(before);
    expect(child.execFile).not.toHaveBeenCalled();
    expect(child.execFileSync).not.toHaveBeenCalled();
    expect(child.spawn).not.toHaveBeenCalled();
    expect(child.spawnSync).not.toHaveBeenCalled();
  });
});
