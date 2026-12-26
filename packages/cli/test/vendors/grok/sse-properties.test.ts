import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { GrokApiError } from "../../../src/vendors/grok/errors.js";
import {
  createResponsesState,
  finishResponses,
  parseSseJson,
  reduceResponsesEvent,
  type WireEvent,
} from "../../../src/vendors/grok/sse.js";
import type { GrokStreamEvent } from "../../../src/vendors/grok/types.js";

function reduce(events: WireEvent[], model?: string) {
  const state = createResponsesState(model);
  const out: GrokStreamEvent[] = [];
  for (const event of events) out.push(...reduceResponsesEvent(state, event));
  return { out, state };
}

async function* chunks(parts: Uint8Array[]) {
  for (const part of parts) yield part;
}

async function collectSse(parts: Uint8Array[]) {
  const out: WireEvent[] = [];
  for await (const event of parseSseJson(chunks(parts))) out.push(event);
  return out;
}

const safeText = fc.string({ maxLength: 10 }).map((s) => s.toWellFormed());
const wireEvent = fc.record({
  type: fc.constantFrom(
    "response.output_text.delta",
    "response.reasoning_summary_text.delta",
    "response.function_call_arguments.delta",
  ),
  item_id: fc.constantFrom("a", "b"),
  delta: safeText,
});

function encodeFrames(frames: string[], separator: "\n\n" | "\r\n\r\n"): string {
  return frames.map((frame) => `${frame}${separator}`).join("");
}

describe("parseSseJson properties", () => {
  it("reassembles frames and UTF-8 split at arbitrary chunk boundaries", async () => {
    await fc.assert(
      fc.property(
        fc.array(wireEvent, { maxLength: 8 }),
        fc.constantFrom("\n\n" as const, "\r\n\r\n" as const),
        fc.array(fc.integer({ min: 1, max: 17 }), { maxLength: 30 }),
        async (events, separator, cuts) => {
          const text = encodeFrames(
            events.map((event) => `data: ${JSON.stringify(event)}`),
            separator,
          );
          const bytes = new TextEncoder().encode(text);
          const parts: Uint8Array[] = [];
          let offset = 0;
          for (const cut of cuts) {
            if (offset >= bytes.length) break;
            parts.push(bytes.subarray(offset, offset + cut));
            offset += cut;
          }
          if (offset < bytes.length) parts.push(bytes.subarray(offset));
          expect(await collectSse(parts)).toEqual(events);
        },
      ),
      { numRuns: 80 },
    );
  });

  it("joins multiline data, ignores comments/empty/non-object frames, stops cleanly and rejects bad JSON", async () => {
    const enc = new TextEncoder();
    const events = await collectSse([
      enc.encode(
        [
          ": comment",
          "event: message",
          'data: {"type":"response.created",',
          'data: "response":{"id":"r1"}}',
          "",
          "data: 42",
          "",
          "",
          "data: [DONE]",
          "",
          'data: {"type":"response.in_progress"}',
        ].join("\n"),
      ),
    ]);
    expect(events).toEqual([{ type: "response.created", response: { id: "r1" } }, { type: "response.in_progress" }]);
    const tail = await collectSse([enc.encode('data: {"type":"x"}')]);
    expect(tail).toEqual([{ type: "x" }]);
    await expect(collectSse([enc.encode("data: {oops}\n\n")])).rejects.toBeInstanceOf(GrokApiError);
    expect(await collectSse([enc.encode("\n\n")])).toEqual([]);
  });
});

describe("Responses reducer edge branches", () => {
  it("keeps text/thinking deltas lossless and settles only once", async () => {
    await fc.assert(
      fc.property(
        fc.array(fc.record({ kind: fc.constantFrom("text", "thinking"), delta: safeText }), { maxLength: 10 }),
        (deltas) => {
          const state = createResponsesState("requested");
          const out: GrokStreamEvent[] = [];
          for (const item of deltas) {
            out.push(
              ...reduceResponsesEvent(state, {
                type: item.kind === "text" ? "response.output_text.delta" : "response.reasoning_summary_text.delta",
                item_id: item.kind === "text" ? "text-1" : "think-1",
                delta: item.delta,
              }),
            );
          }
          out.push(...finishResponses(state));
          for (const kind of ["text", "thinking"] as const) {
            const combined = deltas
              .filter((item) => item.kind === kind)
              .map((item) => item.delta)
              .join("");
            const ends = out.filter((event) => event.type === (kind === "text" ? "text_end" : "thinking_end"));
            if (combined) expect(ends.at(-1)).toMatchObject({ [kind]: combined });
            else expect(ends.every((event) => (event as { text?: string; thinking?: string })[kind] === "")).toBe(true);
            const streamed = out
              .filter((event) => event.type === (kind === "text" ? "text_delta" : "thinking_delta"))
              .map((event) => (event as { delta: string }).delta)
              .join("");
            expect(streamed).toBe(combined);
          }
          expect(finishResponses(state)).toEqual([]);
          expect(reduceResponsesEvent(state, { type: "response.output_text.delta", delta: "late" })).toEqual([]);
        },
      ),
      { numRuns: 60 },
    );
  });

  it("maps proxy errors and failed responses with truncated message text", () => {
    expect(() => reduce([{ type: "error", error: "x".repeat(500) }])).toThrow(GrokApiError);
    try {
      reduce([{ type: "error", error: { message: "boom" } }]);
    } catch (error) {
      expect((error as Error).message).toBe("boom");
    }
    try {
      reduce([{ type: "response.failed", response: { error: { message: "failed" } } }]);
    } catch (error) {
      expect((error as Error).message).toBe("failed");
    }
    expect(() => reduce([{ type: "response.failed" }])).toThrow("Grok responses error");
    expect(() => reduce([{ type: "response.incomplete", response: { status: "failed", error: "no detail" } }])).toThrow(
      "no detail",
    );
  });

  it("absorbs response.output when no blocks were streamed, including all item kinds", () => {
    const { out } = reduce(
      [
        {
          type: "response.completed",
          response: {
            id: "resp_all",
            model: "upstream-model",
            status: "completed",
            usage: { input_tokens: 3, output_tokens: 2 },
            output: [
              { id: "r1", type: "reasoning", summary: [{ text: "why " }, { text: "yes" }] },
              {
                id: "t1",
                type: "message",
                content: [
                  { type: "output_text", text: "hello" },
                  { type: "refusal", text: "no" },
                ],
              },
              { id: "f1", type: "function_call", call_id: "c1", name: "doit", arguments: '{"a":1}' },
              { id: "u1", type: "unknown" },
              { id: "empty", type: "message", content: [] },
            ],
          },
        },
      ],
      "requested",
    );
    expect(out).toContainEqual({ type: "thinking_end", index: 0, thinking: "why yes" });
    expect(out).toContainEqual({ type: "text_end", index: 1, text: "hello" });
    expect(out).toContainEqual({
      type: "tool_call_end",
      index: 2,
      id: "c1",
      name: "doit",
      arguments: { a: 1 },
      argumentsJson: '{"a":1}',
    });
    expect(out.at(-1)).toMatchObject({
      type: "done",
      stopReason: "toolUse",
      responseId: "resp_all",
      upstreamModel: "upstream-model",
    });
    expect(out.some((event) => event.type === "usage")).toBe(true);
    expect(out.some((event) => event.type === "text_end" && event.text === "")).toBe(true);
  });

  it("handles item-done completion, duplicate lookups and ignored item types", () => {
    const { out } = reduce([
      { type: "response.created", response: { id: "r1" } },
      { type: "response.reasoning_summary_text.done", item_id: "rs", text: "summary only" },
      { type: "response.output_item.done", item: { id: "rs", type: "reasoning", summary: [{ text: "ignored" }] } },
      { type: "response.output_item.done", item: { id: "m1", type: "message", content: [{ text: "msg" }] } },
      {
        type: "response.output_item.added",
        item: { id: "fc1", type: "function_call", call_id: "call", name: "n" },
      },
      { type: "response.function_call_arguments.delta", item_id: "fc1", delta: '{"x":' },
      { type: "response.function_call_arguments.delta", item_id: "fc1", delta: "2}" },
      { type: "response.function_call_arguments.done", item_id: "fc1", name: "renamed", arguments: '{"x":2}' },
      { type: "response.output_item.done", item: { id: "fc1", type: "function_call", name: "final", arguments: "" } },
      { type: "response.output_item.done", item: { id: "skip", type: "web_search_call" } },
      { type: "response.output_item.added", item: { id: "skip2", type: "web_search_call" } },
      { type: "response.output_item.added", item: undefined },
      { type: "response.output_text.delta", item_id: "m2", text: "fallback" },
      { type: "response.reasoning_summary_text.delta", item_id: "rs2", delta: "" },
      { type: "response.output_text.delta", item_id: "m2", delta: "" },
      {
        type: "response.output_item.added",
        item: { id: "f2", type: "function_call", call_id: "c2", name: "early", arguments: '{"e":1}' },
      },
      { type: "some.unknown.event" },
      { type: "response.completed", response: { status: "completed" } },
    ]);
    expect(out).toContainEqual({ type: "thinking_end", index: 0, thinking: "summary only" });
    expect(out).toContainEqual({ type: "text_end", index: 1, text: "msg" });
    expect(out.some((event) => event.type === "text_end" && event.text === "fallback")).toBe(true);
    expect(out).toContainEqual({
      type: "tool_call_end",
      index: 2,
      id: "call",
      name: "renamed",
      arguments: { x: 2 },
      argumentsJson: '{"x":2}',
    });
    expect(out.some((event) => event.type === "tool_call_delta" && event.id === "c2")).toBe(true);
    expect(out.some((event) => event.type === "tool_call_end" && event.id === "c2" && event.name === "early")).toBe(
      true,
    );
    expect(out.filter((event) => event.type === "start")).toHaveLength(1);
  });

  it("keeps non-object and malformed tool arguments raw with an empty object", () => {
    for (const raw of ["[1,2]", '"str"', "42", "null", "{bad"]) {
      const { out } = reduce([
        { type: "response.function_call_arguments.done", item_id: "f", name: "t", arguments: raw },
      ]);
      expect(out).toContainEqual({
        type: "tool_call_end",
        index: 0,
        id: "f",
        name: "t",
        arguments: {},
        argumentsJson: raw,
      });
    }
    const { out } = reduce([
      { type: "response.function_call_arguments.done", item_id: "f", name: "t", arguments: "   " },
    ]);
    expect(out).toContainEqual({
      type: "tool_call_end",
      index: 0,
      id: "f",
      name: "t",
      arguments: {},
      argumentsJson: "{}",
    });
  });
});
