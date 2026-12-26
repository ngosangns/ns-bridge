import { describe, expect, it } from "vitest";
import {
  createDevinHttpError,
  DevinApiError,
  DevinStreamError,
  devinRateLimitResetMs,
  isDevinAuthError,
  isDevinCapacityError,
  isDevinContextOverflowError,
  isDevinRateLimitError,
  readConnectTrailerError,
} from "../../../src/vendors/devin/errors.js";
import { BillingStrategy, TeamsTier } from "../../../src/vendors/devin/proto/devin-messages.js";
import { calculateDevinCost } from "../../../src/vendors/devin/stream.js";
import { buildDevinUsageReport } from "../../../src/vendors/devin/usage.js";

function http(operation: string, status: number, body: string | Uint8Array, headers: Record<string, string> = {}) {
  const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
  const response = new Response(bytes, { status, statusText: status === 502 ? "Bad Gateway" : "", headers });
  return createDevinHttpError(operation, response, bytes);
}

describe("Devin HTTP/protocol error classification", () => {
  it("extracts bounded plain or JSON error details and suppresses unsafe ones", () => {
    expect(http("GetChat", 500, "  plain failure  ").message).toBe("Devin GetChat error 500: plain failure");
    expect(http("GetChat", 502, '{"error":{"message":"  nested  "}}').message).toBe(
      "Devin GetChat error 502 Bad Gateway: nested",
    );
    expect(http("GetChat", 500, '{"error":"  string error  "}').message).toBe("Devin GetChat error 500: string error");
    expect(http("GetChat", 500, '{"message":"top"}').message).toBe("Devin GetChat error 500: top");
    expect(http("GetChat", 500, '{"message":"  "}').message).toBe("Devin GetChat error 500");
    expect(http("GetChat", 500, "[1,2]").message).toBe("Devin GetChat error 500: [1,2]");
    expect(http("GetChat", 500, "not json").message).toBe("Devin GetChat error 500: not json");
    expect(http("GetChat", 500, "<!DOCTYPE html><html>b</html>").message).toBe("Devin GetChat error 500");
    expect(http("GetChat", 500, "html", { "content-type": "text/html; charset=utf-8" }).message).toBe(
      "Devin GetChat error 500",
    );
    expect(http("GetChat", 500, Uint8Array.from([0xff])).message).toBe("Devin GetChat error 500");
    expect(http("GetChat", 500, "bad\u0007control").message).toBe("Devin GetChat error 500");
    const longAscii = "a".repeat(5000);
    expect(http("GetChat", 500, longAscii).message.length).toBeLessThan(5000);
    expect(http("GetChat", 500, longAscii).message.endsWith("a")).toBe(true);
    expect(http("GetChat", 500, `{"error":{"message":"${longAscii}"}}`).message.length).toBe(
      "Devin GetChat error 500: ".length + 4096,
    );
    const surrogateBoundary = `${"a".repeat(4095)}😀tail`;
    const message = http("GetChat", 500, surrogateBoundary).message;
    expect(message).toBe(`Devin GetChat error 500: ${"a".repeat(4095)}`);
    expect(http("GetChat", 503, "x", { "x-trace": "t1" }).headers).toEqual({ "x-trace": "t1" });
  });

  it("reads Connect trailers with guarded shapes, detail summaries and evidence bounds", () => {
    expect(readConnectTrailerError("")).toBeNull();
    expect(readConnectTrailerError("not json")).toBeNull();
    expect(readConnectTrailerError("[]")).toBeNull();
    expect(readConnectTrailerError("{}")).toBeNull();
    expect(readConnectTrailerError('{"error":5}')).toBeNull();
    expect(readConnectTrailerError('{"error":{}}')).toBeNull();
    expect(readConnectTrailerError('{"error":{"code":"only-code"}}')).toMatchObject({
      code: "only-code",
      message: "",
      formatted: "Devin stream error only-code: ",
    });
    expect(readConnectTrailerError('{"error":{"message":"only-message"}}')?.formatted).toBe(
      "Devin stream error: only-message",
    );
    expect(readConnectTrailerError('{"error":{"code":"c","message":"m","details":[]}}')?.detail).toBeUndefined();
    expect(readConnectTrailerError('{"error":{"code":"c","message":"m","details":[1,{}]}}')?.detail).toBeUndefined();
    const valueOnly = readConnectTrailerError(
      JSON.stringify({ error: { code: "c", message: "m", details: [{ value: "v", debug: 7 }] } }),
    );
    expect(valueOnly?.detail).toBe("7");
    const valueFallback = readConnectTrailerError(
      JSON.stringify({ error: { code: "c", message: "m", details: [{ value: "v" }, { type: "t" }] } }),
    );
    expect(valueFallback?.detail).toBe("v; t");
    const huge = readConnectTrailerError(
      JSON.stringify({
        error: {
          code: "c",
          message: "m",
          details: [{ type: "t".repeat(3000), debug: "d".repeat(3000) }],
        },
      }),
    );
    expect(huge?.detail?.endsWith("…")).toBe(true);
    expect(huge!.raw.length).toBe(2001);
    const multi = readConnectTrailerError(
      JSON.stringify({
        error: {
          code: "c",
          message: "m",
          details: Array.from({ length: 3 }, (_, i) => ({ type: `t${i}`, debug: "x".repeat(800) })),
        },
      }),
    );
    expect(multi?.detail?.endsWith("…")).toBe(true);
    const badJsonDebug = readConnectTrailerError(
      JSON.stringify({ error: { code: "c", message: "m", details: [{ type: "t", value: "v" }] } }),
    );
    expect(badJsonDebug?.detail).toBe("t: v");
    const circularLike = readConnectTrailerError(
      '{"error":{"code":"c","message":"m","details":[{"type":"t","debug":{"a":1}}]}}',
    );
    expect(circularLike?.detail).toBe('t: {"a":1}');
  });

  it("classifies auth, rate limit, capacity, overflow and reset windows", () => {
    expect(isDevinAuthError(http("x", 401, ""))).toBe(true);
    expect(isDevinAuthError(http("x", 403, ""))).toBe(true);
    expect(isDevinAuthError(http("x", 500, ""))).toBe(false);
    expect(isDevinAuthError(new DevinStreamError("x", "permission_denied"))).toBe(true);
    expect(isDevinAuthError(new DevinStreamError("x", "unauthenticated"))).toBe(true);
    expect(isDevinAuthError(new DevinStreamError("x", "other"))).toBe(false);
    expect(isDevinAuthError(new Error("x"))).toBe(false);

    expect(isDevinRateLimitError(http("x", 429, ""))).toBe(true);
    expect(isDevinRateLimitError(http("x", 400, ""))).toBe(false);
    expect(isDevinRateLimitError(new DevinStreamError("x", "resource_exhausted"))).toBe(true);
    expect(isDevinRateLimitError(new DevinStreamError("quota", "other"))).toBe(true);
    expect(isDevinRateLimitError(new DevinStreamError("x", "quota"))).toBe(false);
    expect(isDevinRateLimitError(new DevinStreamError("hit rate limit"))).toBe(true);
    expect(isDevinRateLimitError(new DevinStreamError("nope"))).toBe(false);
    expect(isDevinRateLimitError(new Error("rate limit"))).toBe(false);
    expect(devinRateLimitResetMs(new DevinStreamError("reset in 33 minutes", "resource_exhausted"))).toBe(1_980_000);
    expect(devinRateLimitResetMs(new DevinStreamError("reset in 1.5 hours", "resource_exhausted"))).toBe(5_400_000);
    expect(devinRateLimitResetMs(new DevinStreamError("reset in 2 seconds", "resource_exhausted"))).toBe(2_000);
    expect(devinRateLimitResetMs(new DevinStreamError("reset in 0 minutes", "resource_exhausted"))).toBeUndefined();
    expect(devinRateLimitResetMs(new DevinStreamError("soon", "resource_exhausted"))).toBeUndefined();
    expect(devinRateLimitResetMs(http("x", 429, "reset in 1 minute"))).toBe(60_000);

    expect(isDevinCapacityError(http("x", 502, ""))).toBe(true);
    expect(isDevinCapacityError(http("x", 503, ""))).toBe(true);
    expect(isDevinCapacityError(http("x", 529, ""))).toBe(true);
    expect(isDevinCapacityError(http("x", 500, ""))).toBe(false);
    expect(isDevinCapacityError(new DevinStreamError("x", "unavailable"))).toBe(true);
    expect(isDevinCapacityError(new DevinStreamError("x", "deadline_exceeded"))).toBe(true);
    expect(isDevinCapacityError(new DevinStreamError("capacity issue"))).toBe(true);
    expect(isDevinCapacityError(new DevinStreamError("overloaded"))).toBe(true);
    expect(isDevinCapacityError(new DevinStreamError("other"))).toBe(false);
    expect(isDevinCapacityError(new Error("x"))).toBe(false);
    expect(isDevinContextOverflowError(new DevinStreamError("x", "invalid_argument", true))).toBe(true);
    expect(isDevinAuthError(new DevinApiError("x", "op", 401))).toBe(true);
  });
});

describe("Devin usage report", () => {
  it("returns null without user status and fills optional fields only when present", () => {
    expect(buildDevinUsageReport({} as any)).toBeNull();
    const minimal = buildDevinUsageReport({ userStatus: { email: "  ", userId: "", teamId: "" } } as any);
    expect(minimal).toMatchObject({ limits: [], raw: expect.any(Object) });
    expect(minimal).not.toHaveProperty("email");
    expect(minimal).not.toHaveProperty("accountId");
    expect(minimal).not.toHaveProperty("orgId");
    expect(minimal).not.toHaveProperty("planName");
    expect(minimal).not.toHaveProperty("overageBalanceUsd");
  });

  it("builds credits and quota windows from plan info with clamps, hidden flags and plan end", () => {
    const report = buildDevinUsageReport({
      userStatus: {
        email: " person@example.com ",
        userId: " user-1 ",
        teamId: " team-1 ",
        teamsTier: TeamsTier.PRO,
        planStatus: {
          planEnd: { seconds: 1000n, nanos: 500_000_000 },
          usedPromptCredits: -5,
          availablePromptCredits: 40,
          usedFlowCredits: 0,
          availableFlowCredits: 0,
          usedFlexCredits: 5,
          availableFlexCredits: -2,
          dailyQuotaRemainingPercent: 150,
          dailyQuotaResetAtUnix: 0n,
          weeklyQuotaRemainingPercent: -20,
          weeklyQuotaResetAtUnix: 1234n,
          overageBalanceMicros: 1_250_000n,
          planInfo: { planName: "Team", teamsTier: TeamsTier.TEAMS },
        },
      },
      planInfo: {
        planName: "",
        teamsTier: TeamsTier.DEVIN_PRO,
        devinInfo: { orgId: " org-1 ", accountDisplayName: " Acme " },
        monthlyPromptCredits: 100,
        monthlyFlowCredits: 0,
        monthlyFlexCreditPurchaseAmount: 50,
        hideDailyQuota: false,
        hideWeeklyQuota: false,
        billingStrategy: BillingStrategy.QUOTA,
      },
    } as any);
    expect(report).toMatchObject({
      email: "person@example.com",
      accountId: "user-1",
      orgId: "org-1",
      orgName: "Acme",
      planName: "Devin Pro",
      planEnd: 1_000_500,
      overageBalanceUsd: 1.25,
    });
    expect(report?.limits.map((limit) => [limit.id, limit.used, limit.limit, limit.remaining, limit.resetsAt])).toEqual(
      [
        ["devin:credits:prompt", 0, 100, 40, 1_000_500],
        ["devin:credits:flex", 5, 50, 0, 1_000_500],
        ["devin:quota:daily", 0, 100, 100, undefined],
        ["devin:quota:weekly", 100, 100, 0, 1_234_000],
      ],
    );
    const fallback = buildDevinUsageReport({
      userStatus: {
        email: "e",
        userId: "u",
        teamId: "t",
        teamsTier: TeamsTier.DEVIN_TEAMS,
        planStatus: {
          planEnd: { seconds: 0n, nanos: 0 },
          overageBalanceMicros: 0n,
          usedPromptCredits: 0,
          availablePromptCredits: 0,
          usedFlowCredits: 0,
          availableFlowCredits: 0,
          usedFlexCredits: 0,
          availableFlexCredits: 0,
          dailyQuotaRemainingPercent: 50,
          dailyQuotaResetAtUnix: 0n,
          weeklyQuotaRemainingPercent: 25,
          weeklyQuotaResetAtUnix: 500n,
          planInfo: { planName: "", teamsTier: TeamsTier.DEVIN_TEAMS, hideDailyQuota: true, hideWeeklyQuota: false },
        },
      },
    } as any);
    expect(fallback).toMatchObject({ orgId: "t", planName: "Devin Teams" });
    expect(fallback).not.toHaveProperty("planEnd");
    expect(fallback?.limits.map((limit) => limit.id)).toEqual(["devin:quota:weekly"]);
    const zeroOver = buildDevinUsageReport({
      userStatus: {
        email: "e",
        userId: "u",
        teamId: "t",
        planStatus: {
          planInfo: { planName: "", teamsTier: TeamsTier.UNSPECIFIED },
          overageBalanceMicros: 0n,
          usedPromptCredits: 0,
          availablePromptCredits: 0,
          usedFlowCredits: 0,
          availableFlowCredits: 0,
          usedFlexCredits: 0,
          availableFlexCredits: 0,
          dailyQuotaRemainingPercent: 0,
          dailyQuotaResetAtUnix: 0n,
          weeklyQuotaRemainingPercent: 0,
          weeklyQuotaResetAtUnix: 0n,
        },
      },
    } as any);
    expect(zeroOver).not.toHaveProperty("overageBalanceUsd");
    expect(zeroOver).not.toHaveProperty("planName");
  });

  it("calculates per-million token cost for every bucket", () => {
    const cost = calculateDevinCost(
      { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 1 },
      { input: 1_000_000, output: 500_000, cacheRead: 2_000_000, cacheWrite: 250_000 },
    );
    expect(cost).toEqual({ input: 2, output: 5, cacheRead: 0.4, cacheWrite: 0.25, total: 7.65 });
  });
});
