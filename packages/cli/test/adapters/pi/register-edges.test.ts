import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  devinCatalogStatus,
  escapeDevinApiKeyLiteral,
  formatDevinUsage,
  refreshDevinModels,
  resolveDevinApiKeyConfig,
  resolveDevinToken,
} from "../../../src/adapters/pi/devin/register.js";
import { refreshGrokModels, registerGrokProvider } from "../../../src/adapters/pi/grok/register.js";
import {
  kiroCatalogStatus,
  refreshKiroModels,
  streamKiroForPi,
  toPiKiroModel,
} from "../../../src/adapters/pi/kiro/register.js";
import { CatalogCache } from "../../../src/adapters/pi/shared/catalog-cache.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ns-pi-register-"));
  dirs.push(dir);
  return dir;
}

function mockPi() {
  const providers = new Map<string, any>();
  const commands = new Map<string, any>();
  const handlers: Array<{ event: string; fn: (...args: any[]) => unknown }> = [];
  return {
    providers,
    commands,
    handlers,
    api: {
      registerProvider: vi.fn((id: string, config: unknown) => providers.set(id, config)),
      registerCommand: vi.fn((name: string, config: unknown) => commands.set(name, config)),
      on: vi.fn((event: string, fn: (...args: any[]) => unknown) => handlers.push({ event, fn })),
    },
  };
}

function memoryCache(path: string, nowRef: { value: number }) {
  const files = new Map<string, string>();
  return new CatalogCache({
    cacheDir: "/mem-cache",
    ttlMs: 10_000,
    now: () => nowRef.value,
    fs: {
      existsSync: (p) => files.has(String(p)),
      readFileSync: (p) => {
        const value = files.get(String(p));
        if (!value) throw new Error("ENOENT");
        return value;
      },
      writeFileSync: (p, data) => void files.set(String(p), String(data)),
      mkdirSync: () => undefined,
      renameSync: (a, b) => {
        files.set(String(b), files.get(String(a)) ?? "");
        files.delete(String(a));
      },
    },
  });
}

describe("Devin Pi registration helpers", () => {
  it("escapes literal API keys so every dollar is doubled, and prefers env references", async () => {
    await fc.assert(
      fc.property(fc.string({ maxLength: 20 }), (token) => {
        const escaped = escapeDevinApiKeyLiteral(token);
        expect(escaped.replaceAll("$$", "$")).toBe(token);
        expect((escaped.match(/\$/g) ?? []).length).toBe((token.match(/\$/g) ?? []).length * 2);
      }),
      { numRuns: 80 },
    );
    expect(
      resolveDevinApiKeyConfig(
        { DEVIN_API_KEY: "a", DEVIN_SESSION_TOKEN: "b", WINDSURF_API_KEY: "c" },
        { readFiles: false },
      ),
    ).toBe("$DEVIN_API_KEY");
    expect(
      resolveDevinApiKeyConfig(
        { DEVIN_API_KEY: "  ", DEVIN_SESSION_TOKEN: "b", WINDSURF_API_KEY: "c" },
        { readFiles: false },
      ),
    ).toBe("$DEVIN_SESSION_TOKEN");
    expect(resolveDevinApiKeyConfig({ WINDSURF_API_KEY: "c" }, { readFiles: false })).toBe("$WINDSURF_API_KEY");
    expect(resolveDevinApiKeyConfig({}, { readFiles: false })).toBeUndefined();

    const path = join(tempDir(), "credentials.toml");
    writeFileSync(path, 'windsurf_api_key = "devin-session-token$abc"\n');
    expect(resolveDevinApiKeyConfig({}, { paths: [path] })).toBe("devin-session-token$$abc");
    expect(resolveDevinToken({ DEVIN_API_KEY: "env" }, { readFiles: false })).toBe("env");
    expect(resolveDevinToken({}, { paths: [join(tempDir(), "missing"), path] })).toBe("devin-session-token$abc");
  });

  it("formats Devin usage rows with percent, limits, reset times and extra balance", () => {
    const now = Date.parse("2026-10-20T12:00:00Z");
    const usage = {
      planName: "Pro",
      email: "person@example.com",
      overageBalanceUsd: 12.345,
      limits: [
        { label: "Daily", unit: "percent", used: 42.6, limit: 100 },
        { label: "Weekly", unit: "credits", used: 3, limit: 10, resetsAt: now + 3600_000 },
        { label: "Monthly", unit: "requests", used: 7 },
        { label: "Expired", unit: "percent", used: 1, resetsAt: now - 1000 },
      ],
    } as any;
    const text = formatDevinUsage(usage, now);
    expect(text).toContain("Devin Pro (person@example.com)");
    expect(text).toContain("Daily: 43% used");
    expect(text).toContain("Weekly: 3 / 10 credits — resets ");
    expect(text).toContain("Monthly: 7 requests");
    expect(text).toMatch(/Expired: 1% used\n/);
    expect(text).toContain("Extra balance: $12.35");
    const minimal = formatDevinUsage(
      { planName: undefined, email: undefined, limits: [], overageBalanceUsd: undefined } as any,
      now,
    );
    expect(minimal).toBe("Devin plan");
    expect(devinCatalogStatus()).toMatch(/^devin: \d+ model\(s\)/);
  });

  it("refreshes Devin models from the cached catalog when no token or fetch is available", async () => {
    const noToken = await refreshDevinModels({ token: undefined, force: true });
    expect(noToken.models.length).toBeGreaterThan(0);
    expect(noToken.fromCache).toBe(true);
    const withToken = await refreshDevinModels({
      token: "tok",
      force: true,
      fetchImpl: vi.fn(async () => new Response("no", { status: 500 })) as any,
    });
    expect(withToken.models.length).toBeGreaterThan(0);
    expect(withToken.fromCache).toBe(true);
  });
});

describe("Kiro Pi registration helpers", () => {
  it("projects catalog models and reports status and empty/credentialed catalogs", async () => {
    const projected = toPiKiroModel({
      id: "kiro-model",
      name: "Kiro Model",
      reasoning: true,
      input: ["text", "image"],
      cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 },
      contextWindow: 200_000,
      maxTokens: 8_000,
      kiroModelId: "wire-id",
      efforts: ["low", "high"],
      region: "us-east-1",
    } as any);
    expect(projected).toMatchObject({
      id: "kiro-model",
      kiroModelId: "wire-id",
      thinkingLevelMap: { low: "low", high: "high", medium: null },
    });
    expect(kiroCatalogStatus()).toMatch(/^kiro: \d+ model\(s\) for us-east-1/);
    expect(kiroCatalogStatus("eu-west-1")).toContain("for eu-west-1");

    const empty = await refreshKiroModels({ allowNetwork: false });
    expect(empty).toEqual({ models: [], fromCache: false, region: "us-east-1" });
    const withKey = await refreshKiroModels({ token: "ksk_test", allowNetwork: false });
    expect(withKey.region).toBe("us-east-1");
    expect(Array.isArray(withKey.models)).toBe(true);
    expect(withKey.fromCache).toBe(true);
    expect(typeof streamKiroForPi).toBe("function");
  });
});

describe("Grok Pi registration and cache branches", () => {
  it("serves fallback, stale cache and fresh cache without spawning the CLI", async () => {
    const nowRef = { value: 1000 };
    const cache = memoryCache("/unused", nowRef);
    const cold = await refreshGrokModels({ allowCli: false, cache });
    expect(cold.source).toBe("fallback");
    expect(cold.fromCache).toBe(false);
    expect(cold.models.length).toBeGreaterThan(0);
    const forcedCold = await refreshGrokModels({ allowCli: false, force: true, cache });
    expect(forcedCold.source).toBe("fallback");

    cache.store(
      "grok",
      [
        {
          id: "cached-model",
          name: "Cached Model",
          api: "grok-cli",
          provider: "grok",
          baseUrl: "grok-cli://local",
          reasoning: true,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 100_000,
          maxTokens: 8_000,
        } as any,
      ],
      { version: "grok-cli-v1" },
    );
    const fresh = await refreshGrokModels({ allowCli: false, cache });
    expect(fresh).toMatchObject({ fromCache: true, source: "cache" });
    expect(fresh.models.map((m) => m.id)).toEqual(["cached-model"]);
    expect(fresh.models[0]?.cost.cacheRead).toBe(0);

    nowRef.value = 20_000;
    const stale = await refreshGrokModels({ allowCli: false, cache });
    expect(stale).toMatchObject({ fromCache: false, source: "cache" });
    expect(stale.models.map((m) => m.id)).toEqual(["cached-model"]);
  });

  it("registers Grok, exposes dynamic models and answers every /grok action", async () => {
    const { api, providers, commands, handlers } = mockPi();
    await registerGrokProvider(api as never);
    expect(providers.has("grok")).toBe(true);
    const config = providers.get("grok");
    expect(config.name).toBe("Grok");
    expect(config.api).toBe("grok-cli");
    expect(config.apiKey).toBe("grok-cli");
    expect(config.models.length).toBeGreaterThan(0);
    expect(await config.fetchDynamicModels()).toBeNull();
    expect(await config.refreshModels()).toBe(config.models);

    const command = commands.get("grok");
    expect(command.handler).toBeTypeOf("function");
    const notes: Array<{ msg: string; level: string }> = [];
    const ctx = { hasUI: true, ui: { notify: (msg: string, level: string = "info") => notes.push({ msg, level }) } };
    await command.handler("", ctx);
    expect(notes.at(-1)?.msg).toContain("provider: grok");
    expect(notes.at(-1)?.msg).toContain("binary: (missing)");
    expect(notes.at(-1)?.msg).toContain("auth: missing/unknown");
    await command.handler("models", ctx);
    expect(notes.at(-1)?.msg).toContain("Grok models");
    await command.handler("refresh", ctx);
    expect(notes.at(-1)?.msg).toContain("ns-bridge models refresh grok");
    await command.handler("refresh-models", ctx);
    expect(notes.at(-1)?.msg).toContain("ns-bridge models refresh grok");
    await command.handler("bogus", ctx);
    expect(notes.at(-1)).toMatchObject({ level: "warning" });
    expect(notes.at(-1)?.msg).toContain("Unknown action");
    const count = notes.length;
    await command.handler("status", { hasUI: false, ui: { notify: () => notes.push({ msg: "x", level: "x" }) } });
    expect(notes.length).toBe(count);

    const sessionStart = handlers.find((h) => h.event === "session_start");
    expect(sessionStart).toBeTruthy();
    sessionStart!.fn();
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
});
