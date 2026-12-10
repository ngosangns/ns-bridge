import { describe, expect, it } from "vitest";
import { opencodeModelWindow, windowForThreshold } from "../src/compaction-policy.js";

/** The default rule OMP and OpenCode apply: hold back max(15%, 16384), compact at the rest. */
function compactsAt(window: number): number {
  return window - Math.max(Math.floor(window * 0.15), 16_384);
}

describe("windowForThreshold", () => {
  it.each([150_000, 170_000, 231_200, 383_616, 20_000])("is the smallest window whose rule reaches %i", (threshold) => {
    const window = windowForThreshold(threshold);
    expect(compactsAt(window)).toBeGreaterThanOrEqual(threshold);
    expect(compactsAt(window - 1)).toBeLessThan(threshold);
  });

  it("matches the documented Arnict GLM figure", () => {
    expect(windowForThreshold(383_616)).toBe(451_312);
  });
});

describe("opencodeModelWindow", () => {
  it("lands a 1M Kiro Claude model on the 150K target", () => {
    const window = opencodeModelWindow(
      { id: "claude-sonnet-5-5", contextWindow: 1_000_000, maxTokens: 128_000 },
      "kiro",
    );
    expect(compactsAt(window)).toBeGreaterThanOrEqual(150_000);
    expect(compactsAt(window - 1)).toBeLessThan(150_000);
  });

  it("lands a GPT-5.6 model on the 272K tier rule (231,200)", () => {
    const window = opencodeModelWindow({ id: "gpt-5-6-luna", contextWindow: 922_000, maxTokens: 128_000 }, "kiro");
    expect(compactsAt(window)).toBeGreaterThanOrEqual(231_200);
    expect(compactsAt(window - 1)).toBeLessThan(231_200);
  });

  it("never exceeds the window the vendor serves", () => {
    expect(opencodeModelWindow({ id: "m", contextWindow: 200_000, thresholdTokens: 190_000 }, "devin")).toBe(200_000);
  });

  it("registers the 400K GLM window below Arnict's native 1M window", () => {
    const window = opencodeModelWindow(
      { id: "zai/glm-5.3-flash", contextWindow: 400_000, maxContextWindow: 1_048_576, maxTokens: 131_072 },
      "arnict",
    );
    expect(window).toBe(451_312);
  });
});
