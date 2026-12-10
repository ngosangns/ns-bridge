import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type OpencodeContext,
  type OpencodeSdk,
  registerOpencodeProviders,
} from "../../../src/adapters/opencode/register.js";
import { startLocalServer } from "../../../src/adapters/opencode/server.js";
import type { CatalogPaths } from "../../../src/catalog.js";

const sdk: OpencodeSdk = {
  Provider: {
    ID: { make: (value) => value },
    Info: { empty: (id) => ({ id, name: id, activation: "auto", package: "" }) },
  },
  Model: {
    ID: { make: (value) => value },
    Info: {
      default: (providerID, id) => ({
        id,
        modelID: id,
        providerID,
        name: id,
        capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
        variants: [],
        limit: { context: 200_000, output: 32_000 },
      }),
    },
  },
};

interface Added {
  info: { id: string; settings: { baseURL: string; apiKey: string } };
  models: Array<{ id: string; variants: Array<{ id: string; body: unknown }> }>;
}

function fakeContext() {
  const added: Added[] = [];
  let transform: ((editor: { add(input: Added): void }) => void) | undefined;
  const reload = vi.fn(async () => {
    added.length = 0;
    transform?.({ add: (input) => added.push(input) });
  });
  const ctx = {
    provider: {
      transform: async (callback: typeof transform) => {
        transform = callback;
        transform?.({ add: (input) => added.push(input) });
      },
      reload,
    },
  } as unknown as OpencodeContext;
  return { ctx, added, reload };
}

let dir: string;
let paths: CatalogPaths;

function writeKiroCatalog(contextWindow: number, mtime: number) {
  writeFileSync(
    paths.kiro,
    JSON.stringify({
      regions: {
        "us-east-1": {
          fetchedAt: 1,
          models: [{ id: "claude-haiku-4-5", name: "Haiku", contextWindow, maxTokens: 64_000 }],
        },
      },
    }),
  );
  utimesSync(paths.kiro, mtime, mtime);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "ns-bridge-opencode-"));
  paths = {
    kiro: join(dir, "kiro.json"),
    devin: join(dir, "devin.json"),
    grok: join(dir, "grok.json"),
    arnict: join(dir, "arnict.json"),
    qoder: join(dir, "qoder.json"),
  };
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("registerOpencodeProviders", () => {
  it("registers only vendors with a catalog, each pointing at the loopback server with variants", async () => {
    writeKiroCatalog(200_000, 1);
    const { ctx, added } = fakeContext();
    const cleanup = await registerOpencodeProviders(sdk, ctx, {
      env: { NS_BRIDGE_PROVIDERS: join(dir, "providers.json") },
      catalogPaths: paths,
      pollMs: 3_600_000,
    });
    try {
      expect(added.map((entry) => entry.info.id)).toEqual(["kiro"]);
      const [kiro] = added;
      expect(kiro?.info.settings.baseURL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/kiro\/v1$/);
      expect(kiro?.info.settings.apiKey).toMatch(/^[0-9a-f]{48}$/);
      expect(kiro?.models[0]?.variants.map((variant) => variant.id)).toEqual(["low", "medium", "high", "xhigh", "max"]);
      expect(kiro?.models[0]?.variants[2]?.body).toEqual({ output_config: { effort: "high" } });
    } finally {
      await cleanup();
    }
  });

  it("honours providers.json", async () => {
    writeKiroCatalog(200_000, 1);
    writeFileSync(join(dir, "providers.json"), JSON.stringify({ kiro: false }));
    const { ctx, added } = fakeContext();
    const cleanup = await registerOpencodeProviders(sdk, ctx, {
      env: { NS_BRIDGE_PROVIDERS: join(dir, "providers.json") },
      catalogPaths: paths,
      pollMs: 3_600_000,
    });
    try {
      expect(added).toEqual([]);
    } finally {
      await cleanup();
    }
  });

  it("closes the server on cleanup", async () => {
    writeKiroCatalog(200_000, 1);
    const { ctx, added } = fakeContext();
    const cleanup = await registerOpencodeProviders(sdk, ctx, {
      env: { NS_BRIDGE_PROVIDERS: join(dir, "providers.json") },
      catalogPaths: paths,
      pollMs: 3_600_000,
    });
    const url = added[0]?.info.settings.baseURL ?? "";
    expect((await fetch(`${url.replace(/\/kiro\/v1$/, "")}/healthz`)).status).toBe(200);
    await cleanup();
    await expect(fetch(`${url.replace(/\/kiro\/v1$/, "")}/healthz`)).rejects.toThrow();
  });

  it("reloads once when a catalog changes and serves the new snapshot", async () => {
    writeKiroCatalog(200_000, 1);
    const { ctx, added, reload } = fakeContext();
    const cleanup = await registerOpencodeProviders(sdk, ctx, {
      env: { NS_BRIDGE_PROVIDERS: join(dir, "providers.json") },
      catalogPaths: paths,
      pollMs: 20,
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(reload).not.toHaveBeenCalled();
      writeKiroCatalog(400_000, 5);
      await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(reload).toHaveBeenCalledTimes(1);
      // 200K registered at 200K. A Claude model past 200K compacts at the 150K target, which OpenCode's
      // 15% buffer reaches from a 176,470 window (the figure DEVELOPER.md documents).
      expect(added[0]?.models[0]).toMatchObject({ id: "claude-haiku-4-5", limit: { context: 176_470 } });
    } finally {
      await cleanup();
    }
  });

  it("starts a token-protected loopback server and logs nothing", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const server = await startLocalServer();
    try {
      expect((await fetch(`http://127.0.0.1:${server.port}/kiro/v1/models`)).status).toBe(401);
      const ok = await fetch(`http://127.0.0.1:${server.port}/kiro/v1/models`, {
        headers: { "x-api-key": server.token },
      });
      expect(ok.status).toBe(200);
      expect(log).not.toHaveBeenCalled();
    } finally {
      await server.close();
      log.mockRestore();
    }
  });
});
