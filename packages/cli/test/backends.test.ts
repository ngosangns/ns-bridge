import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => {
  class ArnictApiError extends Error {
    constructor(
      public status: number,
      message = "arnict",
    ) {
      super(message);
    }
  }
  class ArnictAuthError extends Error {}
  class KiroApiError extends Error {
    constructor(
      public status: number,
      message = "kiro",
    ) {
      super(message);
    }
  }
  class GrokAuthError extends Error {}
  class QoderAuthError extends Error {}
  class QoderApiError extends Error {}
  const fn = () => vi.fn();
  return {
    ArnictApiError,
    ArnictAuthError,
    KiroApiError,
    GrokAuthError,
    QoderAuthError,
    QoderApiError,
    resolveKiroCredentials: fn(),
    refreshKiroToken: fn(),
    isKiroExpired: fn(),
    getCachedKiroModels: fn(),
    readKiroSession: fn(),
    resolveApiRegion: fn(),
    resolveKiroUsageTracking: fn(),
    streamKiro: fn(),
    formatSafeError: fn(),
    resolveDevinCredentials: fn(),
    credentialsFromToken: fn(),
    isDevinExpired: fn(),
    refreshDevinToken: fn(),
    getCachedDevinModels: fn(),
    streamDevin: fn(),
    isDevinAuthError: fn(),
    readGrokCatalog: fn(),
    streamGrok: fn(),
    readArnictCatalog: fn(),
    streamArnict: fn(),
    readQoderCatalog: fn(),
    streamQoder: fn(),
    qoderCatalogCacheDir: fn(),
  };
});

vi.mock("../src/vendors/kiro/index.js", () => ({
  formatSafeError: m.formatSafeError,
  getCachedModels: m.getCachedKiroModels,
  isExpired: m.isKiroExpired,
  KiroApiError: m.KiroApiError,
  readKiroSession: m.readKiroSession,
  refreshKiroToken: m.refreshKiroToken,
  resolveApiRegion: m.resolveApiRegion,
  resolveKiroCredentials: m.resolveKiroCredentials,
  resolveKiroUsageTracking: m.resolveKiroUsageTracking,
  streamKiro: m.streamKiro,
}));
vi.mock("../src/vendors/devin/index.js", () => ({
  credentialsFromToken: m.credentialsFromToken,
  getCachedModels: m.getCachedDevinModels,
  isDevinAuthError: m.isDevinAuthError,
  isExpired: m.isDevinExpired,
  refreshDevinToken: m.refreshDevinToken,
  resolveDevinCredentials: m.resolveDevinCredentials,
  streamDevin: m.streamDevin,
}));
vi.mock("../src/vendors/grok/index.js", () => ({
  GROK_CATALOG_CACHE_DIR_ENV: "NS_GROK_CATALOG_CACHE_DIR",
  GROK_DEFAULT_CONTEXT_WINDOW: 256_000,
  GrokAuthError: m.GrokAuthError,
  readGrokCatalog: m.readGrokCatalog,
  streamGrok: m.streamGrok,
}));
vi.mock("../src/vendors/arnict/index.js", () => ({
  ARNICT_CATALOG_CACHE_DIR_ENV: "NS_ARNICT_CATALOG_CACHE_DIR",
  ArnictApiError: m.ArnictApiError,
  ArnictAuthError: m.ArnictAuthError,
  readArnictCatalog: m.readArnictCatalog,
  streamArnict: m.streamArnict,
}));
vi.mock("../src/vendors/qoder/index.js", () => ({
  QoderApiError: m.QoderApiError,
  QoderAuthError: m.QoderAuthError,
  qoderCatalogCacheDir: m.qoderCatalogCacheDir,
  readQoderCatalog: m.readQoderCatalog,
  streamQoder: m.streamQoder,
}));

import { createBundledBackends } from "../src/adapters/local/backends.js";

const tool = {
  name: "ping",
  description: "echo",
  parameters: { type: "object", properties: {} },
};

function context(overrides: Record<string, unknown> = {}) {
  return {
    messages: [{ role: "user" as const, content: [{ type: "text" as const, text: "hi" }] }],
    systemPrompt: "sys",
    tools: [tool],
    ...overrides,
  };
}

function request(overrides: Record<string, unknown> = {}) {
  return {
    model: "model-1",
    context: context(),
    effort: "high" as const,
    maxTokens: 128,
    sessionId: "sess-1",
    signal: new AbortController().signal,
    ...overrides,
  };
}

async function collect(iterable: AsyncIterable<unknown>) {
  const events = [];
  for await (const event of iterable) events.push(event);
  return events;
}

beforeEach(() => {
  vi.clearAllMocks();
  m.resolveApiRegion.mockImplementation((region?: string) => region ?? "us-east-1");
  m.resolveKiroCredentials.mockResolvedValue({
    access: "kiro-access",
    refresh: "r",
    expires: Date.now() + 1000,
    clientId: "",
    clientSecret: "",
    region: "eu-west-1",
    authMethod: "idc",
    profileArn: "arn:profile",
  });
  m.isKiroExpired.mockReturnValue(false);
  m.refreshKiroToken.mockImplementation(async (creds) => ({ ...creds, access: "refreshed-kiro" }));
  m.readKiroSession.mockReturnValue({ region: "eu-west-1" });
  m.getCachedKiroModels.mockReturnValue([
    { id: "model-1", name: "Kiro Pro" },
    { id: "other", name: "Other" },
  ]);
  m.resolveKiroUsageTracking.mockReturnValue({ estimateCacheUsage: true });
  m.streamKiro.mockImplementation(async function* () {
    yield { type: "text", text: "from-kiro" };
  });
  m.formatSafeError.mockImplementation((e: unknown) => `safe:${e instanceof Error ? e.message : String(e)}`);

  m.resolveDevinCredentials.mockReturnValue({ apiKey: "devin-key" });
  m.credentialsFromToken.mockImplementation((token: string) => ({
    access: token,
    refresh: token,
    expires: Date.now() + 1000,
    authMethod: "oauth",
  }));
  m.isDevinExpired.mockReturnValue(false);
  m.refreshDevinToken.mockImplementation(async (creds) => ({ ...creds, access: "refreshed-devin" }));
  m.getCachedDevinModels.mockReturnValue([{ id: "model-1", name: "Devin" }]);
  m.streamDevin.mockImplementation(async function* () {
    yield { type: "text", text: "from-devin" };
  });
  m.isDevinAuthError.mockReturnValue(false);

  m.readGrokCatalog.mockImplementation(({ cacheDir }: { cacheDir: string }) =>
    cacheDir === "/custom-grok"
      ? [{ id: "model-1", name: "Grok", contextWindow: 500_000 }]
      : [{ id: "other", name: "Other", contextWindow: 100_000 }],
  );
  m.streamGrok.mockImplementation(async function* () {
    yield { type: "text", text: "from-grok" };
  });

  m.readArnictCatalog.mockReturnValue([{ id: "model-1", name: "Arnict" }]);
  m.streamArnict.mockImplementation(async function* () {
    yield { type: "text", text: "from-arnict" };
  });
  m.readQoderCatalog.mockReturnValue([{ id: "model-1", name: "Qoder" }]);
  m.streamQoder.mockImplementation(async function* () {
    yield { type: "text", text: "from-qoder" };
  });
  m.qoderCatalogCacheDir.mockReturnValue("/qoder-cache");
});

describe("bundled local backends", () => {
  it("lists each vendor's catalog and reports safe formatted errors", () => {
    const backends = createBundledBackends();
    expect(backends.kiro.listModels()).toEqual([
      { id: "model-1", name: "Kiro Pro" },
      { id: "other", name: "Other" },
    ]);
    expect(m.getCachedKiroModels).toHaveBeenCalledWith("eu-west-1");
    m.readKiroSession.mockReturnValue(undefined);
    backends.kiro.listModels();
    expect(m.getCachedKiroModels).toHaveBeenLastCalledWith("us-east-1");

    expect(backends.devin.listModels()).toEqual([{ id: "model-1", name: "Devin" }]);
    expect(backends.grok.listModels()).toEqual([{ id: "other", name: "Other" }]);
    expect(m.readGrokCatalog).toHaveBeenCalledWith({ cacheDir: expect.stringContaining(".pi") });
    expect(backends.arnict.listModels()).toEqual([{ id: "model-1", name: "Arnict" }]);
    expect(backends.qoder.listModels()).toEqual([{ id: "model-1", name: "Qoder" }]);
    expect(m.readQoderCatalog).toHaveBeenCalledWith({ cacheDir: "/qoder-cache" });

    expect(backends.kiro.formatError?.(new Error("bad"))).toBe("safe:bad");
    expect(backends.devin.formatError?.(new Error("bad"))).toBe("bad");
    expect(backends.devin.formatError?.("plain")).toBe("plain");
    expect(backends.grok.formatError?.("plain")).toBe("plain");
  });

  it("streams Kiro with region, profile, usage estimate and declared tool names", async () => {
    const backends = createBundledBackends();
    const events = await collect(backends.kiro.stream(request()));
    expect(events).toEqual([{ type: "text", text: "from-kiro" }]);
    expect(m.streamKiro).toHaveBeenCalledWith(
      expect.objectContaining({
        model: { id: "model-1", name: "Kiro Pro", region: "eu-west-1", profileArn: "arn:profile" },
        effort: "high",
        accessToken: "kiro-access",
        sessionId: "sess-1",
        profileArn: "arn:profile",
        usageTracking: { estimateCacheUsage: true },
        canDiscardEmittedBlocks: false,
        tools: [{ name: "ping", description: "echo", parameters: tool.parameters }],
      }),
    );

    m.isKiroExpired.mockReturnValue(true);
    await collect(backends.kiro.stream(request({ context: context({ tools: undefined }) })));
    expect(m.refreshKiroToken).toHaveBeenCalled();
    expect(m.streamKiro).toHaveBeenLastCalledWith(
      expect.objectContaining({ accessToken: "refreshed-kiro", tools: undefined }),
    );
  });

  it("reports missing Kiro logins, unknown models and Kiro API error statuses", async () => {
    const backends = createBundledBackends();
    m.resolveKiroCredentials.mockResolvedValue(undefined);
    let missing: unknown;
    try {
      await collect(backends.kiro.stream(request()));
    } catch (error) {
      missing = error;
    }
    expect(backends.kiro.errorStatus?.(missing)).toBe(401);
    expect(backends.kiro.errorStatus?.(new m.KiroApiError(401))).toBe(401);
    expect(backends.kiro.errorStatus?.(new m.KiroApiError(403))).toBe(401);
    expect(backends.kiro.errorStatus?.(new m.KiroApiError(429))).toBeUndefined();
    expect(backends.kiro.errorStatus?.(new m.GrokAuthError())).toBe(401);

    m.resolveKiroCredentials.mockResolvedValue({
      access: "a",
      refresh: "r",
      expires: Date.now(),
      clientId: "",
      clientSecret: "",
      region: "us-east-1",
      authMethod: "idc",
    });
    await expect(collect(backends.kiro.stream(request({ model: "missing" })))).rejects.toThrow(/Unknown Kiro model/);
    m.streamKiro.mockImplementationOnce(() => {
      throw new m.KiroApiError(400);
    });
    await expect(collect(backends.kiro.stream(request()))).rejects.toBeInstanceOf(m.KiroApiError);
  });

  it("streams Devin with and without maxTokens, refreshes expired tokens and maps errors", async () => {
    const backends = createBundledBackends();
    expect(await collect(backends.devin.stream(request()))).toEqual([{ type: "text", text: "from-devin" }]);
    expect(m.streamDevin).toHaveBeenCalledWith(
      expect.objectContaining({ apiKey: "devin-key", maxTokens: 128, effort: "high", signal: expect.any(AbortSignal) }),
    );
    const { maxTokens: _, ...noMax } = request();
    await collect(backends.devin.stream(noMax));
    expect(m.streamDevin.mock.calls[1][0]).not.toHaveProperty("maxTokens");
    m.isDevinExpired.mockReturnValue(true);
    await collect(backends.devin.stream(noMax));
    expect(m.refreshDevinToken).toHaveBeenCalled();

    m.resolveDevinCredentials.mockReturnValue(undefined);
    await expect(collect(backends.devin.stream(request()))).rejects.toThrow(/No Devin session found/);
    m.resolveDevinCredentials.mockReturnValue({ apiKey: "devin-key" });
    await expect(collect(backends.devin.stream(request({ model: "missing" })))).rejects.toThrow(/Unknown Devin model/);
    m.isDevinAuthError.mockReturnValueOnce(true).mockReturnValue(false);
    expect(backends.devin.errorStatus?.(new Error("x"))).toBe(401);
    expect(backends.devin.errorStatus?.(new Error("y"))).toBeUndefined();
  });

  it("streams Grok with catalog window, cache key and 401 mapping", async () => {
    const backends = createBundledBackends();
    vi.stubEnv("NS_GROK_CATALOG_CACHE_DIR", "/custom-grok");
    try {
      expect(await collect(backends.grok.stream(request()))).toEqual([{ type: "text", text: "from-grok" }]);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(m.streamGrok).toHaveBeenCalledWith(
      expect.objectContaining({
        model: "model-1",
        contextWindow: 500_000,
        promptCacheKey: "sess-1",
        effort: "high",
        signal: expect.any(AbortSignal),
      }),
    );
    const { sessionId: _, ...noSession } = request({ model: "missing" });
    m.readGrokCatalog.mockReturnValue([]);
    await collect(backends.grok.stream(noSession));
    expect(m.streamGrok).toHaveBeenLastCalledWith(expect.objectContaining({ contextWindow: 256_000 }));
    expect(m.streamGrok.mock.calls.at(-1)![0]).not.toHaveProperty("promptCacheKey");

    expect(backends.grok.errorStatus?.(new m.GrokAuthError())).toBe(401);
    expect(backends.grok.errorStatus?.(new Error("nope"))).toBeUndefined();
  });

  it("streams Arnict and Qoder and maps their API error statuses", async () => {
    const backends = createBundledBackends();
    expect(await collect(backends.arnict.stream(request()))).toEqual([{ type: "text", text: "from-arnict" }]);
    expect(m.streamArnict).toHaveBeenCalledWith(
      expect.objectContaining({
        model: "model-1",
        effort: "high",
        sessionId: "sess-1",
        tools: [{ name: "ping", description: "echo", parameters: tool.parameters }],
      }),
    );
    expect(await collect(backends.qoder.stream(request()))).toEqual([{ type: "text", text: "from-qoder" }]);
    expect(m.streamQoder).toHaveBeenCalledWith(
      expect.objectContaining({ model: "model-1", effort: "high", sessionId: "sess-1" }),
    );

    expect(backends.arnict.errorStatus?.(new m.ArnictAuthError())).toBe(401);
    expect(backends.arnict.errorStatus?.(new m.ArnictApiError(401))).toBe(401);
    expect(backends.arnict.errorStatus?.(new m.ArnictApiError(403))).toBe(401);
    expect(backends.arnict.errorStatus?.(new m.ArnictApiError(500))).toBeUndefined();
    expect(backends.arnict.errorStatus?.(new Error("x"))).toBeUndefined();
    expect(backends.qoder.errorStatus?.(new m.QoderAuthError())).toBe(401);
    expect(backends.qoder.errorStatus?.(new m.QoderApiError("service temporarily unavailable"))).toBe(529);
    expect(backends.qoder.errorStatus?.(new m.QoderApiError("other"))).toBeUndefined();
  });
});
