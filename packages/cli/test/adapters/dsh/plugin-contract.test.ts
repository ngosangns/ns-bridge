// ABOUTME: Guards the cordis plugin contract dsh loads every provider adapter by.

import { describe, expect, it } from "vitest";
import * as arnict from "../../../src/adapters/dsh/arnict/index.js";
import * as devin from "../../../src/adapters/dsh/devin/index.js";
import * as grok from "../../../src/adapters/dsh/grok/index.js";
import * as kiro from "../../../src/adapters/dsh/kiro/index.js";
import * as qoder from "../../../src/adapters/dsh/qoder/index.js";

const PLUGINS = { kiro, devin, grok, arnict, qoder } as const;

describe.each(Object.entries(PLUGINS))("dsh plugin %s", (provider, plugin) => {
  it("exports the cordis plugin surface dsh's loader activates by", () => {
    expect(plugin.name).toBe(`llm-${provider}`);
    expect(typeof plugin.apply).toBe("function");
    expect(plugin.Config).toBeDefined();
  });

  it("injects only the service every deployment mounts", () => {
    // `attachments` is deliberately absent: a text-only deployment never mounts
    // it, and a required inject would leave the whole plugin pending at boot.
    expect(plugin.inject).toEqual(["llm"]);
  });

  it("defaults the route to its own provider", () => {
    expect(plugin.Config({} as never).provider).toBe(provider);
  });
});

describe("dsh plugin display names", () => {
  it("default to the name shown in model selectors", () => {
    expect(grok.Config({} as never).displayName).toBe("Grok");
    expect(arnict.Config({} as never).displayName).toBe("Arnict");
  });
});
