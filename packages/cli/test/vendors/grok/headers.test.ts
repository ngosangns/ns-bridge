import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_PROXY_BASE,
  FALLBACK_GROK_CLIENT_VERSION,
  grokProxyBase,
  grokResponseHeaders,
  resolveGrokClientVersion,
} from "../../../src/vendors/grok/headers.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "grok-headers-"));
  dirs.push(dir);
  return dir;
}

describe("Grok CLI proxy headers", () => {
  it("uses the default proxy base and strips trailing slashes from overrides", () => {
    expect(grokProxyBase({})).toBe(DEFAULT_PROXY_BASE);
    expect(grokProxyBase({ GROK_CLI_CHAT_PROXY_BASE_URL: "   " })).toBe(DEFAULT_PROXY_BASE);
    expect(grokProxyBase({ GROK_CLI_CHAT_PROXY_BASE_URL: " https://proxy.example/v1/ " })).toBe(
      "https://proxy.example/v1",
    );
  });

  it("prefers the env client version, then the models cache, then the fallback", async () => {
    const home = tempDir();
    mkdirSync(join(home, ".grok"));
    writeFileSync(join(home, ".grok", "models_cache.json"), JSON.stringify({ grok_version: " 9.9.9 " }));
    expect(
      await resolveGrokClientVersion({
        env: { GROK_CLIENT_VERSION: " 2.0.0 " },
        home,
      }),
    ).toBe("2.0.0");
    expect(await resolveGrokClientVersion({ env: {}, home })).toBe("9.9.9");
    expect(await resolveGrokClientVersion({ env: {}, cachePath: join(home, "missing.json") })).toBe(
      FALLBACK_GROK_CLIENT_VERSION,
    );
    writeFileSync(join(home, "bad.json"), "{broken");
    expect(await resolveGrokClientVersion({ env: {}, cachePath: join(home, "bad.json") })).toBe(
      FALLBACK_GROK_CLIENT_VERSION,
    );
    writeFileSync(join(home, "blank.json"), JSON.stringify({ grok_version: "   " }));
    expect(await resolveGrokClientVersion({ env: {}, cachePath: join(home, "blank.json") })).toBe(
      FALLBACK_GROK_CLIENT_VERSION,
    );
  });

  it("builds required proxy headers and only adds a trimmed conversation id when present", () => {
    const headers = grokResponseHeaders({
      accessToken: "tok",
      clientVersion: "1.2.3",
      modelId: "grok-model",
    });
    expect(headers).toEqual({
      "Content-Type": "application/json",
      Authorization: "Bearer tok",
      "X-XAI-Token-Auth": "xai-grok-cli",
      "x-grok-client-version": "1.2.3",
      "x-grok-client-identifier": "grok-shell",
      "x-grok-client-mode": "xai-grok-cli",
      "User-Agent": "grok-cli/1.2.3",
      "x-grok-model-override": "grok-model",
    });
    const withConversation = grokResponseHeaders({
      accessToken: "tok",
      clientVersion: "1.2.3",
      modelId: "m",
      conversationId: "  conv-1  ",
    });
    expect(withConversation["x-grok-conv-id"]).toBe("conv-1");
    expect(
      grokResponseHeaders({ accessToken: "t", clientVersion: "v", modelId: "m", conversationId: "   " }),
    ).not.toHaveProperty("x-grok-conv-id");
  });
});
