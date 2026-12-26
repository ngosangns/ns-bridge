import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { exponentialBackoff, headerRecordSource, parseRetryAfterMs } from "../../src/util/retry.js";

describe("retry header/backoff properties", () => {
  it("converts non-negative Retry-After seconds, milliseconds headers and past HTTP dates", async () => {
    const now = Date.parse("2026-10-20T12:00:00.000Z");
    await fc.assert(
      fc.property(fc.integer({ min: 0, max: 1_000_000 }), (seconds) => {
        expect(parseRetryAfterMs(headerRecordSource({ "retry-after": String(seconds) }), now)).toBe(seconds * 1000);
        expect(parseRetryAfterMs(headerRecordSource({ "retry-after-ms": String(seconds) }), now)).toBe(seconds);
        expect(parseRetryAfterMs(headerRecordSource({ "x-ratelimit-reset-after": String(seconds) }), now)).toBe(
          seconds * 1000,
        );
      }),
      { numRuns: 80 },
    );
    await fc.assert(
      fc.property(fc.integer({ min: 1, max: 86_400 }), (offsetSeconds) => {
        const future = new Date(now + offsetSeconds * 1000).toUTCString();
        expect(parseRetryAfterMs(headerRecordSource({ "retry-after": future }), now)).toBe(offsetSeconds * 1000);
      }),
      { numRuns: 40 },
    );
    expect(parseRetryAfterMs(headerRecordSource({ "retry-after": "Sun, 19 Oct 2026 12:00:00 GMT" }), now)).toBe(0);
    expect(parseRetryAfterMs(headerRecordSource({ "retry-after": "-5" }), now)).toBeUndefined();
    expect(parseRetryAfterMs(headerRecordSource({ "retry-after": "   " }), now)).toBeUndefined();
    expect(parseRetryAfterMs(headerRecordSource({ "retry-after": "1e400" }), now)).toBeUndefined();
    expect(parseRetryAfterMs(headerRecordSource({ "retry-after-ms": "-1" }), now)).toBeUndefined();
    expect(parseRetryAfterMs(headerRecordSource({ "retry-after": "not a date" }), now)).toBeUndefined();
    // An invalid earlier header falls through to the next independent source.
    expect(
      parseRetryAfterMs(
        headerRecordSource({ "retry-after-ms": "-1", "retry-after": "2", "x-ratelimit-reset-after": "3" }),
        now,
      ),
    ).toBe(2000);
    expect(parseRetryAfterMs(headerRecordSource({ "x-ratelimit-reset-after": "3", "retry-after": "2" }), now)).toBe(
      2000,
    );
    expect(parseRetryAfterMs(undefined, now)).toBeUndefined();
    expect(parseRetryAfterMs({ get: (name: string) => (name === "retry-after" ? "4" : null) }, now)).toBe(4000);
    expect(headerRecordSource({ "X-Test": "upper" }).get("X-Test")).toBe("upper");
    expect(headerRecordSource({ "x-test": "lower" }).get("X-Test")).toBe("lower");
    expect(headerRecordSource({ other: "x" }).get("missing")).toBeNull();
  });

  it("exponentialBackoff is monotonic, starts at base and never exceeds max", async () => {
    await fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 10_000 }),
        fc.integer({ min: 1, max: 120_000 }),
        fc.integer({ min: 0, max: 30 }),
        (base, max, attempt) => {
          const value = exponentialBackoff(attempt, base, max);
          expect(value).toBe(Math.min(base * 2 ** attempt, max));
          expect(value).toBeLessThanOrEqual(max);
          expect(value).toBeGreaterThanOrEqual(0);
          if (attempt === 0) expect(value).toBe(Math.min(base, max));
          if (attempt < 30) {
            const next = exponentialBackoff(attempt + 1, base, max);
            expect(next).toBeGreaterThanOrEqual(value);
          }
        },
      ),
      { numRuns: 100 },
    );
  });
});
