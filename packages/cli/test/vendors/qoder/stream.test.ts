import { describe, expect, it } from "vitest";
import { QoderApiError, QoderModelBusyError } from "../../../src/vendors/qoder/errors.js";
import { streamQoder } from "../../../src/vendors/qoder/stream.js";
import type { QoderStreamEvent } from "../../../src/vendors/qoder/types.js";

const AUTH = { mode: "pat" as const, token: "test-token" };
const MESSAGES = [{ role: "user" as const, content: [{ type: "text" as const, text: "hi" }] }];

function frame(delta: Record<string, unknown>, finish: string | null = null): unknown {
  return {
    id: "chatcmpl-test",
    model: "dfmodel",
    choices: [{ delta, finish_reason: finish, index: 0 }],
  };
}

function wireText(frames: readonly string[]): string {
  return `${frames.map((entry) => `data: ${entry}\n\n`).join("")}data: [DONE]\n\n`;
}

function chunked(text: string, size: number): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  let at = 0;
  return new ReadableStream({
    pull(controller) {
      if (at >= bytes.length) {
        controller.close();
        return;
      }
      controller.enqueue(bytes.slice(at, at + size));
      at += size;
    },
  });
}

async function collect(text: string, chunkSize = 4096): Promise<QoderStreamEvent[]> {
  const events: QoderStreamEvent[] = [];
  for await (const event of streamQoder({
    model: "dfmodel",
    messages: MESSAGES,
    auth: AUTH,
    fetchImpl: async () => new Response(chunked(text, chunkSize), { status: 200 }),
  })) {
    events.push(event);
  }
  return events;
}

function textOf(events: readonly QoderStreamEvent[], type: "text_delta" | "thinking_delta"): string {
  return events
    .filter((event): event is Extract<QoderStreamEvent, { type: typeof type }> => event.type === type)
    .map((event) => event.delta)
    .join("");
}

const QUEUE_STATUS = {
  isQueued: false,
  modelKey: "kmodel_latest",
  queueCount: 0,
  queueType: "p0",
  retryAfterSeconds: 2,
  serviceAvailable: true,
  waitTime: 0,
};

/** The live shape: a JSON string whose `message` is the queue status JSON. */
function busyReply(): string {
  return JSON.stringify({
    code: "10605",
    message: JSON.stringify(QUEUE_STATUS),
    subCode: "RESOURCE_BUSY",
  });
}

describe("qoder wire stream", () => {
  it("sends a body over 256 KiB to the server", async () => {
    const previousConfig = process.env.QODER_CONFIG_DIR;
    const previousCatalog = process.env.NS_QODER_CATALOG_CACHE_DIR;
    process.env.QODER_CONFIG_DIR = "/tmp/ns-qoder-no-store";
    process.env.NS_QODER_CATALOG_CACHE_DIR = "/tmp/ns-qoder-catalog-missing";
    let bodyBytes = 0;
    try {
      const events = streamQoder({
        model: "efficient",
        messages: [{ role: "user", content: [{ type: "text", text: "x".repeat(100_000) }] }],
        auth: AUTH,
        fetchImpl: async (_input, init) => {
          bodyBytes = Buffer.byteLength(String(init?.body ?? ""));
          return new Response("", { status: 500 });
        },
      });
      await expect(events.next()).rejects.toBeInstanceOf(QoderApiError);
      expect(bodyBytes).toBeGreaterThan(262_144);
    } finally {
      if (previousConfig === undefined) delete process.env.QODER_CONFIG_DIR;
      else process.env.QODER_CONFIG_DIR = previousConfig;
      if (previousCatalog === undefined) delete process.env.NS_QODER_CATALOG_CACHE_DIR;
      else process.env.NS_QODER_CATALOG_CACHE_DIR = previousCatalog;
    }
  });

  it("reports an oversized-body envelope as a context overflow", async () => {
    const previous = process.env.QODER_CONFIG_DIR;
    process.env.QODER_CONFIG_DIR = "/tmp/ns-qoder-no-store";
    const envelope = JSON.stringify({
      body: JSON.stringify({ code: "PAYLOAD_TOO_LARGE", message: "Error in upstream response" }),
      statusCodeValue: 413,
      statusCode: "PAYLOAD_TOO_LARGE",
    });
    try {
      const events = streamQoder({
        model: "efficient",
        messages: MESSAGES,
        auth: AUTH,
        fetchImpl: async () => new Response(wireText([envelope]), { status: 200 }),
      });
      await expect(events.next()).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof QoderApiError &&
          error.message.startsWith("Qoder prompt is too long for this model's context window") &&
          error.message.includes("PAYLOAD_TOO_LARGE"),
      );
    } finally {
      if (previous === undefined) delete process.env.QODER_CONFIG_DIR;
      else process.env.QODER_CONFIG_DIR = previous;
    }
  });

  it("recovers a frame the server wrapped with a raw newline inside a string", async () => {
    const reasoning = JSON.stringify(frame({ reasoning_content: "We need exact strings" }));
    // The model server wraps long frames and can split a JSON string, which is
    // invalid JSON until the injected control character is removed.
    const content1 = JSON.stringify(frame({ content: "packages/editors/viclass && ngosa" })).replace(
      "packages/editors",
      "pack\nages/editors",
    );
    const content2 = JSON.stringify(frame({ content: "ngns 2>&1 | head -100" }));
    const callStart = JSON.stringify(
      frame({ tool_calls: [{ index: 0, id: "call_1", function: { name: "bash", arguments: '{"command": ' } }] }),
    );
    const callArgs1 = JSON.stringify(
      frame({ tool_calls: [{ index: 0, function: { arguments: '"echo \\"packages/editors' } }] }),
    ).replace("packages/editors", "pack\nages/editors");
    const callArgs2 = JSON.stringify(
      frame({ tool_calls: [{ index: 0, function: { arguments: '/viclass && ngosangns 2>&1 | head -100\\""}' } }] }),
    );
    const finish = JSON.stringify(frame({}, "tool_calls"));

    const events = await collect(wireText([reasoning, content1, content2, callStart, callArgs1, callArgs2, finish]));

    expect(textOf(events, "thinking_delta")).toBe("We need exact strings");
    expect(textOf(events, "text_delta")).toBe("packages/editors/viclass && ngosangns 2>&1 | head -100");
    expect(events.find((event) => event.type === "tool_call_end")).toMatchObject({
      type: "tool_call_end",
      name: "bash",
      arguments: { command: 'echo "packages/editors/viclass && ngosangns 2>&1 | head -100"' },
    });
    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "toolUse" });
  });

  it("reassembles frames split across chunk boundaries", async () => {
    const events = await collect(
      wireText([
        JSON.stringify(frame({ reasoning_content: "think " })),
        JSON.stringify(frame({ reasoning_content: "then act" })),
        JSON.stringify(frame({ content: "ok" })),
        JSON.stringify(frame({}, "stop")),
      ]),
      7,
    );
    expect(textOf(events, "thinking_delta")).toBe("think then act");
    expect(textOf(events, "text_delta")).toBe("ok");
    expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "stop" });
  });

  it("posts the signed agent path and unwraps the SSE envelope", async () => {
    const previous = process.env.QODER_CONFIG_DIR;
    process.env.QODER_CONFIG_DIR = "/tmp/ns-qoder-no-store";
    let url = "";
    let headerNames: string[] = [];
    const envelope = JSON.stringify({
      headers: { "Content-Type": ["application/json"] },
      body: JSON.stringify(frame({ content: "pong" }, "stop")),
      statusCodeValue: 200,
      statusCode: "OK",
    });
    try {
      const events: QoderStreamEvent[] = [];
      for await (const event of streamQoder({
        model: "efficient",
        messages: MESSAGES,
        auth: AUTH,
        fetchImpl: async (input, init) => {
          url = String(input);
          headerNames = Object.keys((init?.headers ?? {}) as Record<string, string>);
          return new Response(wireText([envelope]), { status: 200 });
        },
      })) {
        events.push(event);
      }
      const parsed = new URL(url);
      expect(parsed.hostname).toBe("api2.qoder.sh");
      expect(parsed.pathname).toBe("/algo/api/v2/service/pro/sse/agent_chat_generation");
      expect(headerNames).toContain("Cosy-Key");
      expect(headerNames).not.toContain("authorization");
      expect(textOf(events, "text_delta")).toBe("pong");
      expect(events.at(-1)).toMatchObject({ type: "done", stopReason: "stop" });
    } finally {
      if (previous === undefined) delete process.env.QODER_CONFIG_DIR;
      else process.env.QODER_CONFIG_DIR = previous;
    }
  });

  it("surfaces an envelope rejection without calling the reducer", async () => {
    const previous = process.env.QODER_CONFIG_DIR;
    process.env.QODER_CONFIG_DIR = "/tmp/ns-qoder-no-store";
    const envelope = JSON.stringify({
      body: JSON.stringify({ code: "101", message: "Signature invalid" }),
      statusCodeValue: 403,
      statusCode: "FORBIDDEN",
    });
    try {
      const events = streamQoder({
        model: "efficient",
        messages: MESSAGES,
        auth: AUTH,
        fetchImpl: async () => new Response(wireText([envelope]), { status: 200 }),
      });
      await expect(events.next()).rejects.toSatisfy(
        (error: unknown) => error instanceof QoderApiError && /Signature invalid/.test(error.message),
      );
    } finally {
      if (previous === undefined) delete process.env.QODER_CONFIG_DIR;
      else process.env.QODER_CONFIG_DIR = previous;
    }
  });

  it.each([
    ["nested under a 403 envelope", { code: "403", message: busyReply() }, 2000],
    ["as the outer code", { code: "10605", message: JSON.stringify(QUEUE_STATUS) }, 2000],
    [
      "with a fractional wait",
      { code: "10605", message: JSON.stringify({ ...QUEUE_STATUS, retryAfterSeconds: 1.2 }) },
      1200,
    ],
    ["with no wait in the reply", { code: "10605", message: "model queued" }, 2000],
  ])("reports a model-busy reply %s as a retryable busy error", async (_name, body, retryAfterMs) => {
    const previous = process.env.QODER_CONFIG_DIR;
    process.env.QODER_CONFIG_DIR = "/tmp/ns-qoder-no-store";
    const envelope = JSON.stringify({
      body: JSON.stringify(body),
      statusCodeValue: 403,
      statusCode: "FORBIDDEN",
    });
    try {
      const events = streamQoder({
        model: "efficient",
        messages: MESSAGES,
        auth: AUTH,
        fetchImpl: async () => new Response(wireText([envelope]), { status: 200 }),
      });
      await expect(events.next()).rejects.toSatisfy((error: unknown) => {
        if (!(error instanceof QoderModelBusyError) || error.retryAfterMs !== retryAfterMs) return false;
        // Hosts classify by text: no auth word, a transient phrase, and both retry-after forms.
        return (
          !/\b(?:401|403|unauthorized|forbidden|authentication)\b/i.test(error.message) &&
          /service temporarily unavailable/i.test(error.message) &&
          error.message.includes(`retry-after-ms=${retryAfterMs}`) &&
          error.message.includes(`Please retry in ${retryAfterMs / 1000}s`)
        );
      });
    } finally {
      if (previous === undefined) delete process.env.QODER_CONFIG_DIR;
      else process.env.QODER_CONFIG_DIR = previous;
    }
  });
});
