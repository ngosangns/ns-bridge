// ABOUTME: End-to-end tests for streamKiro over a mocked Kiro runtime endpoint.
// ABOUTME: Covers request shape, the neutral event sequence, tool calls, and the retry ladder.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findJsonEnd } from "../../../src/vendors/kiro/bracket-tool-parser.js";
import { resetCacheEstimatorForTests } from "../../../src/vendors/kiro/cache-estimator.js";
import { KiroApiError, KiroTransportError } from "../../../src/vendors/kiro/errors.js";
import type { KiroModel } from "../../../src/vendors/kiro/models.js";
import { capacityRetryConfig } from "../../../src/vendors/kiro/retry.js";
import { type KiroStreamRequest, resetProfileArnCache, streamKiro } from "../../../src/vendors/kiro/stream.js";
import { EMPTY_CONTENT_PLACEHOLDER, toKiroToolName } from "../../../src/vendors/kiro/transform.js";
import type { KiroMessage, KiroStreamEvent } from "../../../src/vendors/kiro/types.js";
import { KIRO_USAGE_TRACKING_DISABLED } from "../../../src/vendors/kiro/usage-tracking.js";
import {
  concatMessages,
  encodeEventMessage,
  encodeExceptionMessage,
  encodeRawExceptionMessage,
} from "./helpers/event-stream.js";
import { RECORD_279_COMMAND, RECORD_279_SUMMARY, RECORD_279_TEXT } from "./helpers/invoke-fixture.js";

const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

function makeModel(overrides?: Partial<KiroModel>): KiroModel {
  return {
    id: "claude-sonnet-4-5",
    kiroModelId: "claude-sonnet-4.5",
    name: "Sonnet",
    reasoning: false,
    input: ["text", "image"],
    cost: ZERO_COST,
    contextWindow: 200000,
    maxTokens: 65536,
    region: "us-east-1",
    ...overrides,
  };
}

function makeRequest(overrides?: Partial<KiroStreamRequest>): KiroStreamRequest {
  return {
    model: makeModel(),
    messages: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
    systemPrompt: "You are helpful",
    accessToken: "test-token",
    ...overrides,
  };
}

/** Split `'{"a":1}{"b":2}'` into individual objects, the way the wire concatenates them. */
function parseJsonObjects(body: string): object[] {
  const objects: object[] = [];
  let pos = 0;
  while (pos < body.length) {
    const start = body.indexOf("{", pos);
    if (start < 0) break;
    const end = findJsonEnd(body, start);
    if (end < 0) break;
    objects.push(JSON.parse(body.substring(start, end + 1)));
    pos = end + 1;
  }
  return objects;
}

function encodeBody(body: string): Uint8Array {
  return concatMessages(...parseJsonObjects(body).map((o) => encodeEventMessage(o)));
}

function makeOkResponse(body: string): Response {
  return makeFramesResponse(encodeBody(body));
}

/** A response built from already-encoded frames, for exception members. */
function makeFramesResponse(frames: Uint8Array): Response {
  return {
    ok: true,
    body: {
      getReader: () => ({
        read: vi
          .fn()
          .mockResolvedValueOnce({ done: false, value: frames })
          .mockResolvedValueOnce({ done: true, value: undefined }),
        releaseLock: () => {},
      }),
      cancel: async () => {},
    },
  } as unknown as Response;
}

/**
 * A response backed by a genuine ReadableStream.
 *
 * `makeOkResponse` hands out a fresh reader on every `getReader()` call, which a
 * real body does not: the second call throws "ReadableStream is locked". Any
 * code path that takes the reader twice therefore passes against the double and
 * fails against the service, so at least one test has to use the real thing.
 */
function makeRealBodyResponse(body: string): Response {
  const frames = encodeBody(body);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(frames);
      controller.close();
    },
  });
  return { ok: true, body: stream } as unknown as Response;
}

/** One response delivered as several reader chunks, so mid-event splits are exercised. */
function makeChunkedResponse(chunks: string[]): Response {
  const read = vi.fn();
  for (const chunk of chunks) read.mockResolvedValueOnce({ done: false, value: encodeBody(chunk) });
  read.mockResolvedValueOnce({ done: true, value: undefined });
  return {
    ok: true,
    body: { getReader: () => ({ read, releaseLock: () => {} }), cancel: async () => {} },
  } as unknown as Response;
}

function makeErrorResponse(status: number, body: string, statusText = "Error"): Response {
  return {
    ok: false,
    status,
    statusText,
    headers: new Headers(),
    text: () => Promise.resolve(body),
  } as unknown as Response;
}

function stubFetch(...responses: Response[]): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn();
  for (const response of responses) fetchMock.mockResolvedValueOnce(response);
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

async function collect(stream: AsyncGenerator<KiroStreamEvent>): Promise<KiroStreamEvent[]> {
  const events: KiroStreamEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

/**
 * Drive the generator under fake timers so the retry ladder's real backoff
 * (seconds) does not become the test's runtime. Each pull advances fake time
 * until it settles, which is what lets a retry's `abortableDelay` elapse.
 */
async function collectThroughBackoff(stream: AsyncGenerator<KiroStreamEvent>): Promise<KiroStreamEvent[]> {
  const events: KiroStreamEvent[] = [];
  const iterator = stream[Symbol.asyncIterator]();
  for (;;) {
    const next = iterator.next();
    let settled = false;
    next.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    for (let tick = 0; tick < 60 && !settled; tick++) {
      await vi.advanceTimersByTimeAsync(1000);
    }
    const result = await next;
    if (result.done) return events;
    events.push(result.value);
  }
}

function requestBody(fetchMock: ReturnType<typeof vi.fn>, call = 0): Record<string, unknown> {
  const init = fetchMock.mock.calls[call]?.[1] as RequestInit;
  return JSON.parse(init.body as string) as Record<string, unknown>;
}

function userInputMessage(fetchMock: ReturnType<typeof vi.fn>, call = 0): Record<string, unknown> {
  const body = requestBody(fetchMock, call) as {
    conversationState: { currentMessage: { userInputMessage: Record<string, unknown> } };
  };
  return body.conversationState.currentMessage.userInputMessage;
}

const TEXT_ONLY = '{"content":"Hi"}{"contextUsagePercentage":10}';

beforeEach(() => {
  resetProfileArnCache(true);
  resetCacheEstimatorForTests();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("streamKiro — request shape", () => {
  it("rejects a call with no access token before touching the network", async () => {
    const fetchMock = stubFetch();
    await expect(collect(streamKiro(makeRequest({ accessToken: "" })))).rejects.toThrow(/credentials not set/i);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("posts to the region's runtime endpoint with a bearer token", async () => {
    const fetchMock = stubFetch(makeOkResponse(TEXT_ONLY));
    await collect(streamKiro(makeRequest()));

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain("generateAssistantResponse");
    expect(url).toContain("us-east-1");
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer test-token");
    expect((init.headers as Record<string, string>).Accept).toBe("application/vnd.amazon.eventstream");
  });

  it("carries the model's profileArn instead of resolving one", async () => {
    const fetchMock = stubFetch(makeOkResponse(TEXT_ONLY));
    const profileArn = "arn:aws:codewhisperer:us-east-1:111111111111:profile/from-model";
    await collect(streamKiro(makeRequest({ model: makeModel({ profileArn }) })));

    expect(requestBody(fetchMock).profileArn).toBe(profileArn);
  });

  it("reuses sessionId as the conversationId so a session keeps one thread", async () => {
    const fetchMock = stubFetch(makeOkResponse(TEXT_ONLY));
    await collect(streamKiro(makeRequest({ sessionId: "session-42" })));

    const body = requestBody(fetchMock) as { conversationState: { conversationId: string } };
    expect(body.conversationState.conversationId).toBe("session-42");
  });

  it("writes the sent fields in the runtime shape and leaves the unused ones off", async () => {
    const fetchMock = stubFetch(makeOkResponse(TEXT_ONLY));
    const profileArn = "arn:aws:codewhisperer:us-east-1:111111111111:profile/from-model";
    const messages: KiroMessage[] = [
      { role: "user", content: [{ type: "text", text: "look" }] },
      {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "call-1",
            name: "read",
            arguments: '{"path":"/tmp/a"}' as unknown as Record<string, unknown>,
          },
        ],
        stopReason: "toolUse",
      },
      {
        role: "toolResult",
        toolCallId: "call-1",
        toolName: "read",
        content: [{ type: "text", text: "file body" }],
        isError: false,
      },
      {
        role: "user",
        content: [
          { type: "text", text: "again" },
          { type: "image", data: "data:image/jpg;base64,aGVsbG8=", mimeType: "image/jpg" },
        ],
      },
    ];
    await collect(
      streamKiro(
        makeRequest({
          model: makeModel({ profileArn }),
          messages,
          tools: [{ name: "read", description: "Read a file", parameters: {} }],
          sessionId: "session-42",
          systemPrompt: "Be brief",
        }),
      ),
    );

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain("generateAssistantResponse");
    expect((init.headers as Record<string, string>)["x-amzn-kiro-agent-mode"]).toBe("vibe");

    const body = requestBody(fetchMock);
    expect(body).toMatchObject({
      profileArn,
      agentMode: "vibe",
      conversationState: {
        chatTriggerType: "MANUAL",
        agentTaskType: "vibe",
        conversationId: "session-42",
      },
    });
    expect(body.systemPrompt).toBeUndefined();
    expect(body.additionalModelRequestFields).toBeUndefined();

    const state = body.conversationState as {
      workspaceId?: string;
      agentContinuationId?: string;
      history: Array<Record<string, unknown>>;
      currentMessage: { userInputMessage: Record<string, unknown> };
    };
    expect(state.workspaceId).toBeUndefined();
    expect(state.agentContinuationId).toBeUndefined();

    const history = state.history;
    const firstUser = history[0]?.userInputMessage as { content: string; modelId: string; origin: string };
    expect(firstUser.content.startsWith("Be brief")).toBe(true);
    expect(firstUser.modelId).toBe("claude-sonnet-4.5");
    expect(firstUser.origin).toBe("KIRO_CLI");

    const assistant = history.find((entry) => {
      const message = entry.assistantResponseMessage as { toolUses?: unknown[] } | undefined;
      return message?.toolUses;
    })?.assistantResponseMessage as { toolUses: Array<{ name: string; toolUseId: string; input: unknown }> };
    expect(assistant.toolUses[0]).toEqual({ name: "read", toolUseId: "call-1", input: { path: "/tmp/a" } });

    const carrier = history.find((entry) => {
      const message = entry.userInputMessage as {
        userInputMessageContext?: { toolResults?: unknown[] };
      };
      return message?.userInputMessageContext?.toolResults;
    })?.userInputMessage as {
      userInputMessageContext: {
        toolResults: Array<{ status: string; toolUseId: string; content: Array<{ text: string }> }>;
      };
    };
    expect(carrier.userInputMessageContext.toolResults[0]).toEqual({
      content: [{ text: "file body" }],
      status: "success",
      toolUseId: "call-1",
    });

    const current = state.currentMessage.userInputMessage;
    expect(current.content).toBe("again");
    expect(current.modelId).toBe("claude-sonnet-4.5");
    expect(current.origin).toBe("KIRO_CLI");
    expect(current.images).toEqual([{ format: "jpeg", source: { bytes: "aGVsbG8=" } }]);
    const tools = (
      current.userInputMessageContext as {
        tools: Array<{
          toolSpecification: { name: string; description?: string; inputSchema: { json: { type: string } } };
        }>;
      }
    ).tools;
    expect(tools[0]?.toolSpecification).toEqual({
      name: "read",
      description: "Read a file",
      inputSchema: { json: { type: "object" } },
    });

    const unused = [
      "systemPrompt",
      "workspaceId",
      "agentContinuationId",
      "editorState",
      "shellState",
      "gitState",
      "envState",
      "consoleState",
      "userSettings",
      "additionalContext",
      "appStudioContext",
      "diagnostic",
      "messageId",
      "supplementaryWebLinks",
      "reasoningContent",
      "clientCacheConfig",
      "useClientCachingOnly",
      "cachePoint",
    ];
    const json = JSON.stringify(body);
    for (const key of unused) expect(json).not.toContain(`"${key}"`);
  });

  it("sends the placeholder prompt for an image-only turn so the attachment still lands", async () => {
    const fetchMock = stubFetch(makeOkResponse(TEXT_ONLY));
    const messages: KiroMessage[] = [
      { role: "user", content: [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }] },
    ];
    await collect(streamKiro(makeRequest({ messages, systemPrompt: "" })));

    const uim = userInputMessage(fetchMock);
    expect(uim.content).toBe(EMPTY_CONTENT_PLACEHOLDER);
    expect(uim.images).toBeDefined();
  });

  it("leaves a tool-result turn's content empty, with the results as the payload", async () => {
    const fetchMock = stubFetch(makeOkResponse(TEXT_ONLY));
    const messages: KiroMessage[] = [
      { role: "user", content: [{ type: "text", text: "read it" }] },
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "/tmp/a" } }],
        stopReason: "toolUse",
      },
      {
        role: "toolResult",
        toolCallId: "call-1",
        toolName: "read",
        content: [{ type: "text", text: "file body" }],
        isError: false,
      },
    ];
    await collect(streamKiro(makeRequest({ messages, systemPrompt: "" })));

    const uim = userInputMessage(fetchMock) as {
      content: string;
      userInputMessageContext?: { toolResults?: unknown[] };
    };
    expect(uim.content).toBe("");
    expect(uim.userInputMessageContext?.toolResults).toHaveLength(1);
  });

  it("synthesizes placeholder tool specs when history references tools the caller no longer declares", async () => {
    const fetchMock = stubFetch(makeOkResponse(TEXT_ONLY));
    const messages: KiroMessage[] = [
      { role: "user", content: [{ type: "text", text: "read it" }] },
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "/tmp/a" } }],
        stopReason: "toolUse",
      },
      {
        role: "toolResult",
        toolCallId: "call-1",
        toolName: "read",
        content: [{ type: "text", text: "file body" }],
        isError: false,
      },
      { role: "user", content: [{ type: "text", text: "thanks" }] },
    ];
    await collect(streamKiro(makeRequest({ messages, tools: [], systemPrompt: "" })));

    const uim = userInputMessage(fetchMock) as {
      userInputMessageContext?: { tools?: Array<{ toolSpecification: { name: string } }> };
    };
    const names = uim.userInputMessageContext?.tools?.map((t) => t.toolSpecification.name) ?? [];
    expect(names).toContain("read");
  });

  it("strips lone surrogates from outbound content", async () => {
    const fetchMock = stubFetch(makeOkResponse(TEXT_ONLY));
    const messages: KiroMessage[] = [{ role: "user", content: [{ type: "text", text: "bad \ud800 pair" }] }];
    await collect(streamKiro(makeRequest({ messages, systemPrompt: "" })));

    const content = userInputMessage(fetchMock).content as string;
    expect(content).not.toContain("\ud800");
    expect(content).toContain("bad");
  });
});

describe("streamKiro — streamed event sequence", () => {
  it("emits start, then one text block, then usage and done", async () => {
    stubFetch(makeOkResponse('{"content":"Hello"}{"content":" world"}{"contextUsagePercentage":12}'));
    const events = await collect(streamKiro(makeRequest()));

    expect(events.map((e) => e.type)).toEqual([
      "start",
      "text_start",
      "text_delta",
      "text_delta",
      "text_end",
      "usage",
      "done",
    ]);
    const end = events.find((e) => e.type === "text_end");
    expect(end).toMatchObject({ index: 0, text: "Hello world" });
  });

  it("keeps identical consecutive content frames, which repetitive output really produces", async () => {
    // The frame shape Kiro sent live for "ha" x60 then "\n=" x30: identical
    // frames back to back are size-chunked text, not a resend.
    const ha = "ah".repeat(16);
    const eq = "\n=".repeat(4);
    const frames = [
      "h",
      "ahah",
      "ahah",
      "ahahahah",
      "ahah",
      ha,
      ha,
      ha,
      "aha",
      "\n=",
      eq,
      eq,
      eq,
      eq,
      eq,
      eq,
      eq,
      "\n=",
    ];
    stubFetch(
      makeOkResponse(`${frames.map((content) => JSON.stringify({ content })).join("")}{"contextUsagePercentage":5}`),
    );
    const events = await collect(streamKiro(makeRequest()));

    expect(events.filter((e) => e.type === "text_delta")).toHaveLength(frames.length);
    expect(events.find((e) => e.type === "text_end")).toMatchObject({ text: `${"ha".repeat(60)}${"\n=".repeat(30)}` });
  });

  it("ignores an empty content frame", async () => {
    stubFetch(makeOkResponse('{"content":"Hi"}{"content":""}{"content":"!"}{"contextUsagePercentage":5}'));
    const events = await collect(streamKiro(makeRequest()));

    expect(events.filter((e) => e.type === "text_delta")).toHaveLength(2);
    expect(events.find((e) => e.type === "text_end")).toMatchObject({ text: "Hi!" });
  });

  it("emits a native thinking block ahead of the text and keeps its signature", async () => {
    stubFetch(
      makeOkResponse('{"text":"weighing it"}{"signature":"sig-abc"}{"content":"Answer"}{"contextUsagePercentage":20}'),
    );
    const events = await collect(streamKiro(makeRequest({ model: makeModel({ reasoning: true }), effort: "high" })));

    const types = events.map((e) => e.type);
    expect(types.indexOf("thinking_start")).toBeLessThan(types.indexOf("text_start"));
    expect(events.find((e) => e.type === "thinking_end")).toMatchObject({
      thinking: "weighing it",
      signature: "sig-abc",
    });
  });

  it("ignores thinking frames when the model is not in a reasoning mode", async () => {
    stubFetch(makeOkResponse('{"text":"hidden"}{"content":"Answer"}{"contextUsagePercentage":20}'));
    const events = await collect(streamKiro(makeRequest()));

    expect(events.some((e) => e.type.startsWith("thinking"))).toBe(false);
    expect(events.find((e) => e.type === "text_end")).toMatchObject({ text: "Answer" });
  });

  it("gives every block its own monotonic index", async () => {
    stubFetch(
      makeOkResponse(
        '{"text":"think"}{"signature":"s"}{"content":"say"}' +
          '{"name":"read","toolUseId":"t1","input":"{\\"path\\":\\"/a\\"}","stop":true}' +
          '{"contextUsagePercentage":30}',
      ),
    );
    const events = await collect(streamKiro(makeRequest({ model: makeModel({ reasoning: true }), effort: "high" })));

    const indexed = events.filter((e): e is Extract<KiroStreamEvent, { index: number }> => "index" in e);
    const firstSeen = [...new Set(indexed.map((e) => e.index))];
    expect(firstSeen).toEqual([...firstSeen].sort((a, b) => a - b));
    expect(new Set(firstSeen).size).toBe(firstSeen.length);
  });
});

describe("streamKiro — tool calls", () => {
  it("emits start, delta and end with parsed arguments", async () => {
    stubFetch(
      makeOkResponse(
        '{"name":"read","toolUseId":"t1","input":"{\\"path\\":\\"/tmp/a\\"}","stop":true}{"contextUsagePercentage":10}',
      ),
    );
    const events = await collect(streamKiro(makeRequest()));

    expect(events.find((e) => e.type === "tool_call_start")).toMatchObject({ id: "t1", name: "read" });
    expect(events.find((e) => e.type === "tool_call_end")).toMatchObject({
      id: "t1",
      name: "read",
      arguments: { path: "/tmp/a" },
    });
    expect(events.find((e) => e.type === "done")).toMatchObject({ stopReason: "toolUse" });
  });

  it("sends a wire-legal spec name for an illegal tool name and reports the call under the host's name", async () => {
    // Kiro rejects any spec name outside [a-zA-Z0-9_-]{1,64} with
    // 400 "Invalid tool use format", so `mcp:fs:read` goes out sanitized; the
    // tool call the model makes against it must come back under the name the
    // host registered, or the host cannot dispatch it.
    const wireName = toKiroToolName("mcp:fs:read");
    const fetchMock = stubFetch(
      makeOkResponse(
        `{"name":"${wireName}","toolUseId":"t1","input":"{\\"path\\":\\"/a\\"}","stop":true}{"contextUsagePercentage":10}`,
      ),
    );
    const events = await collect(
      streamKiro(
        makeRequest({
          tools: [
            {
              name: "mcp:fs:read",
              description: "read a file",
              parameters: { type: "object", properties: { path: { type: "string" } } },
            },
          ],
        }),
      ),
    );

    const uim = userInputMessage(fetchMock) as {
      userInputMessageContext?: { tools?: Array<{ toolSpecification: { name: string } }> };
    };
    expect(uim.userInputMessageContext?.tools?.[0]?.toolSpecification.name).toBe(wireName);
    expect(wireName).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
    expect(events.find((e) => e.type === "tool_call_end")).toMatchObject({
      name: "mcp:fs:read",
      arguments: { path: "/a" },
    });
  });

  it("reports the wire tool name as sent; renaming onto declared tools is the bridge's job", async () => {
    stubFetch(
      makeOkResponse(
        '{"name":"read_file","toolUseId":"t1","input":"{\\"path\\":\\"/a\\"}","stop":true}{"contextUsagePercentage":10}',
      ),
    );
    const events = await collect(
      streamKiro(
        makeRequest({ tools: [{ name: "read", description: "read a file", parameters: { type: "object" } }] }),
      ),
    );

    expect(events.find((e) => e.type === "tool_call_end")).toMatchObject({
      name: "read_file",
      arguments: { path: "/a" },
    });
  });

  it("keeps a training-prior name when the host declared that exact tool", async () => {
    stubFetch(
      makeOkResponse('{"name":"read_file","toolUseId":"t1","input":"{}","stop":true}{"contextUsagePercentage":10}'),
    );
    const events = await collect(
      streamKiro(
        makeRequest({
          tools: [
            { name: "read", description: "read a file", parameters: { type: "object" } },
            { name: "read_file", description: "an MCP tool", parameters: { type: "object" } },
          ],
        }),
      ),
    );

    expect(events.find((e) => e.type === "tool_call_end")).toMatchObject({ name: "read_file" });
  });

  it("passes a wire name the host never declared straight through", async () => {
    stubFetch(
      makeOkResponse('{"name":"mystery_tool","toolUseId":"t7","input":"{}","stop":true}{"contextUsagePercentage":10}'),
    );
    const events = await collect(streamKiro(makeRequest()));

    expect(events.find((e) => e.type === "tool_call_end")).toMatchObject({ name: "mystery_tool" });
  });

  it("assembles tool input split across frames and reader chunks", async () => {
    stubFetch(
      makeChunkedResponse([
        '{"name":"write","toolUseId":"t9","input":"{\\"path\\":"}',
        '{"input":"\\"/tmp/b\\","}',
        '{"input":"\\"body\\":\\"x\\"}"}{"stop":true}',
        '{"contextUsagePercentage":15}',
      ]),
    );
    const events = await collect(streamKiro(makeRequest()));

    expect(events.find((e) => e.type === "tool_call_end")).toMatchObject({
      arguments: { path: "/tmp/b", body: "x" },
    });
  });

  it("treats an omitted input payload as a zero-argument call", async () => {
    stubFetch(makeOkResponse('{"name":"ping","toolUseId":"t2","input":"","stop":true}{"contextUsagePercentage":10}'));
    const events = await collect(streamKiro(makeRequest()));

    expect(events.find((e) => e.type === "tool_call_end")).toMatchObject({ arguments: {} });
    expect(events.find((e) => e.type === "done")).toMatchObject({ stopReason: "toolUse" });
  });

  it("handles several calls in one response", async () => {
    stubFetch(
      makeOkResponse(
        '{"name":"read","toolUseId":"t1","input":"{\\"path\\":\\"/a\\"}","stop":true}' +
          '{"name":"read","toolUseId":"t2","input":"{\\"path\\":\\"/b\\"}","stop":true}' +
          '{"contextUsagePercentage":10}',
      ),
    );
    const events = await collect(streamKiro(makeRequest()));

    const ends = events.filter((e) => e.type === "tool_call_end");
    expect(ends).toHaveLength(2);
    expect(ends.map((e) => (e as { id: string }).id)).toEqual(["t1", "t2"]);
  });

  it("drops a call whose input never parses, and does not report a tool stop", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    stubFetch(
      makeOkResponse(
        '{"content":"here you go"}{"name":"read","toolUseId":"t3","input":"{not json","stop":true}{"contextUsagePercentage":10}',
      ),
    );
    const events = await collect(streamKiro(makeRequest()));

    expect(events.some((e) => e.type === "tool_call_end")).toBe(false);
    const done = events.find((e) => e.type === "done");
    expect(done).toMatchObject({ stopReason: "stop" });
    // The call the model made is gone; the terminal diagnostic is the only
    // channel that can say so. Its wording must stay terminal — no bare
    // retryable HTTP status digits a consumer's classifier could match.
    expect(done).toMatchObject({ errorMessage: expect.stringContaining("unparseable arguments") });
    expect((done as { errorMessage?: string }).errorMessage).not.toMatch(/\b(429|500|502|503|504)\b/);
    expect(warn).toHaveBeenCalled();
  });
});

// `qwen3-coder` stands in for a model the catalog leaves unmarked, where the
// fallback is wanted. Models that emit native tool-use events carry
// `recoverTextToolCalls: false` and are covered at the end of this block.
describe("streamKiro — text-dialect tool-call recovery", () => {
  it("lifts a bracket-dialect call out of the prose and cleans the text", async () => {
    stubFetch(
      makeOkResponse(
        JSON.stringify({ content: 'Sure. [Called read with args: {"path":"/tmp/a"}]' }) +
          '{"contextUsagePercentage":10}',
      ),
    );
    const events = await collect(streamKiro(makeRequest({ model: makeModel({ id: "qwen3-coder" }) })));

    expect(events.find((e) => e.type === "tool_call_end")).toMatchObject({
      name: "read",
      arguments: { path: "/tmp/a" },
    });
    expect((events.find((e) => e.type === "text_end") as { text: string }).text).not.toContain("[Called");
    expect(events.find((e) => e.type === "done")).toMatchObject({ stopReason: "toolUse" });
  });

  it("recovers the XML-dialect leak byte-exactly", async () => {
    stubFetch(makeOkResponse(`${JSON.stringify({ content: RECORD_279_TEXT })}{"contextUsagePercentage":10}`));
    const events = await collect(streamKiro(makeRequest({ model: makeModel({ id: "qwen3-coder" }) })));

    const end = events.find((e) => e.type === "tool_call_end") as {
      name: string;
      arguments: Record<string, unknown>;
    };
    expect(end.name).toBe("shell");
    expect(end.arguments.command).toBe(RECORD_279_COMMAND);
    expect(end.arguments.summary).toBe(RECORD_279_SUMMARY);
  });

  it("lifts a <tool_call> JSON-dialect call under the name the model wrote", async () => {
    const content =
      'Writing it.\n<tool_call>{"name":"write_file","arguments":{"path":"/tmp/x","content":"hi"}}</tool_call>';
    stubFetch(makeOkResponse(`${JSON.stringify({ content })}{"contextUsagePercentage":10}`));
    const events = await collect(
      streamKiro(
        makeRequest({
          model: makeModel({ id: "qwen3-coder" }),
          tools: [{ name: "write", description: "write a file", parameters: { type: "object" } }],
        }),
      ),
    );

    expect(events.find((e) => e.type === "tool_call_end")).toMatchObject({
      name: "write_file",
      arguments: { path: "/tmp/x", content: "hi" },
    });
    expect((events.find((e) => e.type === "text_end") as { text: string }).text).not.toContain("<tool_call>");
    expect(events.find((e) => e.type === "done")).toMatchObject({ stopReason: "toolUse" });
  });

  it("does not lift a <tool_use> block a native-tool-call model merely quoted", async () => {
    const prose = 'Models sometimes write <tool_use>{"name":"read","input":{"path":"/a"}}</tool_use> as text.';
    stubFetch(makeOkResponse(`${JSON.stringify({ content: prose })}{"contextUsagePercentage":10}`));
    const events = await collect(streamKiro(makeRequest({ model: makeModel({ recoverTextToolCalls: false }) })));

    expect(events.some((e) => e.type === "tool_call_end")).toBe(false);
    expect(events.find((e) => e.type === "text_end")).toMatchObject({ text: prose });
  });

  it("leaves prose alone when native tool calls already arrived", async () => {
    stubFetch(
      makeOkResponse(
        JSON.stringify({ content: 'Sure. [Called read with args: {"path":"/tmp/a"}]' }) +
          '{"name":"write","toolUseId":"t1","input":"{}","stop":true}' +
          '{"contextUsagePercentage":10}',
      ),
    );
    const events = await collect(streamKiro(makeRequest({ model: makeModel({ id: "qwen3-coder" }) })));

    const ends = events.filter((e) => e.type === "tool_call_end");
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({ name: "write" });
    expect((events.find((e) => e.type === "text_end") as { text: string }).text).toContain("[Called");
  });

  it("does not lift bracket syntax a native-tool-call model merely quoted", async () => {
    stubFetch(
      makeOkResponse(
        JSON.stringify({ content: 'You would write [Called read with args: {"path":"/tmp/a"}] to do that.' }) +
          '{"contextUsagePercentage":10}',
      ),
    );
    const events = await collect(streamKiro(makeRequest({ model: makeModel({ recoverTextToolCalls: false }) })));

    expect(events.some((e) => e.type === "tool_call_end")).toBe(false);
    expect((events.find((e) => e.type === "text_end") as { text: string }).text).toContain("[Called read with args:");
    expect(events.find((e) => e.type === "done")).toMatchObject({ stopReason: "stop" });
  });

  it("does not lift quoted XML syntax into a shell call a native-tool-call model never made", async () => {
    stubFetch(makeOkResponse(`${JSON.stringify({ content: RECORD_279_TEXT })}{"contextUsagePercentage":10}`));
    const events = await collect(streamKiro(makeRequest({ model: makeModel({ recoverTextToolCalls: false }) })));

    expect(events.some((e) => e.type === "tool_call_end")).toBe(false);
    expect(events.find((e) => e.type === "done")).toMatchObject({ stopReason: "stop" });
  });
});

describe("streamKiro — stop reason and usage", () => {
  it("reports stop when the turn is plain text", async () => {
    stubFetch(makeOkResponse(TEXT_ONLY));
    const events = await collect(streamKiro(makeRequest()));

    expect(events.find((e) => e.type === "done")).toMatchObject({ stopReason: "stop" });
  });

  it("reports length when no contextUsage frame ever arrives", async () => {
    stubFetch(makeOkResponse('{"content":"cut off"}'));
    const events = await collect(streamKiro(makeRequest()));

    expect(events.find((e) => e.type === "done")).toMatchObject({ stopReason: "length" });
  });

  it("prefers the wire usage frame and keeps totalTokens consistent", async () => {
    stubFetch(
      makeOkResponse(
        '{"content":"Hi"}{"tokenUsage":{"uncachedInputTokens":120,"outputTokens":7}}{"contextUsagePercentage":10}',
      ),
    );
    const events = await collect(streamKiro(makeRequest()));

    const usage = (
      events.find((e) => e.type === "usage") as { usage: { input: number; output: number; totalTokens: number } }
    ).usage;
    expect(usage.input).toBe(120);
    expect(usage.output).toBe(7);
    expect(usage.totalTokens).toBe(127);
  });

  // The legacy markers restate what the structured `thinking` field already
  // says, and push an effort-dependent budget into the system prompt. They are
  // dropped wherever the structured field is sent, and kept wherever it is not.
  describe("legacy thinking markers", () => {
    const CLAUDE_SCHEMA = {
      type: "object",
      properties: {
        thinking: { type: "object", properties: { display: { type: "string", enum: ["summarized", "omitted"] } } },
        output_config: { type: "object", properties: { effort: { type: "string", enum: ["low", "high", "max"] } } },
      },
    };

    /** The content actually sent, which is where the system prompt is prepended. */
    async function sentSystemPrompt(overrides: Partial<KiroStreamRequest>): Promise<string> {
      const fetchMock = stubFetch(makeOkResponse(TEXT_ONLY));
      await collect(streamKiro(makeRequest(overrides)));
      const body = JSON.parse(fetchMock.mock.calls[0][1].body);
      return body.conversationState.currentMessage.userInputMessage.content;
    }

    it("omits the legacy markers when the structured thinking field is sent", async () => {
      const content = await sentSystemPrompt({
        model: makeModel({ reasoning: true, additionalModelRequestFieldsSchema: CLAUDE_SCHEMA }),
        effort: "high",
        systemPrompt: "You are helpful",
      });

      expect(content).not.toContain("<thinking_mode>");
      expect(content).toContain("You are helpful");
    });

    it("keeps the system prompt identical across a change of effort", async () => {
      const model = makeModel({ reasoning: true, additionalModelRequestFieldsSchema: CLAUDE_SCHEMA });
      const atHigh = await sentSystemPrompt({ model, effort: "high", systemPrompt: "You are helpful" });
      const atMax = await sentSystemPrompt({ model, effort: "max", systemPrompt: "You are helpful" });

      expect(atHigh).toBe(atMax);
    });

    it("still emits the markers when no structured effort field is available", async () => {
      const content = await sentSystemPrompt({
        model: makeModel({ reasoning: true }),
        systemPrompt: "You are helpful",
      });

      expect(content).toContain("<thinking_mode>enabled</thinking_mode>");
    });
  });

  it("reads a real ReadableStream body, taking its reader exactly once", async () => {
    stubFetch(makeRealBodyResponse('{"content":"Hi"}{"tokenUsage":{"uncachedInputTokens":9,"outputTokens":2}}'));
    const events = await collect(streamKiro(makeRequest()));

    expect(events.find((e) => e.type === "text_end")).toMatchObject({ text: "Hi" });
    expect(events.find((e) => e.type === "done")).toBeDefined();
  });

  it("surfaces cache counts the usage frame reports", async () => {
    stubFetch(
      makeOkResponse(
        '{"content":"Hi"}{"tokenUsage":{"uncachedInputTokens":1000,"outputTokens":7,"cacheReadInputTokens":900,"cacheWriteInputTokens":120}}{"contextUsagePercentage":10}',
      ),
    );
    const events = await collect(streamKiro(makeRequest()));

    const usage = (events.find((e) => e.type === "usage") as { usage: { cacheRead?: number; cacheWrite?: number } })
      .usage;
    expect(usage.cacheRead).toBe(900);
    expect(usage.cacheWrite).toBe(120);
  });

  it("leaves cache counts absent when the usage frame reports none", async () => {
    stubFetch(
      makeOkResponse(
        '{"content":"Hi"}{"tokenUsage":{"uncachedInputTokens":120,"outputTokens":7}}{"contextUsagePercentage":10}',
      ),
    );
    const events = await collect(streamKiro(makeRequest()));

    const usage = (events.find((e) => e.type === "usage") as { usage: { cacheRead?: number; cacheWrite?: number } })
      .usage;
    expect(usage.cacheRead).toBeUndefined();
    expect(usage.cacheWrite).toBeUndefined();
  });

  it("estimates output tokens when the wire reports none, so tool-only turns are not zero", async () => {
    stubFetch(
      makeOkResponse(
        '{"name":"read","toolUseId":"t1","input":"{\\"path\\":\\"/tmp/a\\"}","stop":true}{"contextUsagePercentage":10}',
      ),
    );
    const events = await collect(streamKiro(makeRequest()));

    const usage = (events.find((e) => e.type === "usage") as { usage: { output: number } }).usage;
    expect(usage.output).toBeGreaterThan(0);
  });

  it("derives input tokens from the reported context percentage", async () => {
    stubFetch(makeOkResponse('{"content":"Hi"}{"contextUsagePercentage":25}'));
    const events = await collect(streamKiro(makeRequest()));

    const usage = (events.find((e) => e.type === "usage") as { usage: { input: number; contextPercent?: number } })
      .usage;
    expect(usage.contextPercent).toBe(25);
    expect(usage.input).toBe(50000);
  });

  it("prefers the wire totalTokens over the sum of its parts", async () => {
    // `TokenUsage.uncachedInputTokens` excludes cache reads, so the wire total
    // is the only figure that reflects them. Recomputing from components
    // under-reports whenever a component is omitted.
    stubFetch(
      makeOkResponse(
        '{"content":"Hi"}{"tokenUsage":{"uncachedInputTokens":200,"outputTokens":50,"totalTokens":50250,"cacheReadInputTokens":50000}}',
      ),
    );
    const events = await collect(streamKiro(makeRequest()));

    const usage = (events.find((e) => e.type === "usage") as { usage: { totalTokens: number } }).usage;
    expect(usage.totalTokens).toBe(50250);
  });

  describe("explicit metadataEvent stop reasons", () => {
    it("treats END_TURN as a finished turn even without a contextUsage frame", async () => {
      stubFetch(makeOkResponse('{"content":"Done"}{"stopReason":"END_TURN"}'));
      const events = await collect(streamKiro(makeRequest()));

      expect(events.find((e) => e.type === "done")).toMatchObject({ stopReason: "stop" });
    });

    it("reads the context percentage carried inside tokenUsage", async () => {
      stubFetch(
        makeOkResponse(
          '{"content":"Done"}{"stopReason":"END_TURN","tokenUsage":{"contextUsagePercentage":42,"uncachedInputTokens":7,"outputTokens":1,"totalTokens":8}}',
        ),
      );
      const events = await collect(streamKiro(makeRequest()));

      const usage = (events.find((e) => e.type === "usage") as { usage: { input: number; contextPercent?: number } })
        .usage;
      expect(usage.input).toBe(7);
      expect(usage.contextPercent).toBe(42);
      expect(events.find((e) => e.type === "done")).toMatchObject({ stopReason: "stop" });
    });

    it("reports MAX_TOKENS as length even when a tool call parsed", async () => {
      stubFetch(
        makeOkResponse(
          '{"name":"read","toolUseId":"t1","input":"{\\"path\\":\\"/a\\"}","stop":true}' +
            '{"contextUsagePercentage":5}{"stopReason":"MAX_TOKENS"}',
        ),
      );
      const events = await collect(streamKiro(makeRequest()));

      expect(events.find((e) => e.type === "done")).toMatchObject({ stopReason: "length" });
    });

    it("reports a context-window stop so an overflow detector recognizes it, without retrying", async () => {
      const fetchMock = stubFetch(
        makeOkResponse('{"stopReason":"MODEL_CONTEXT_WINDOW_EXCEEDED"}{"contextUsagePercentage":100}'),
      );
      await expect(collect(streamKiro(makeRequest()))).rejects.toThrow(/context_length_exceeded/);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    // A host routes on the typed fields, so the wording is free to change.
    it("types a terminal wire stop instead of leaving the host to parse the wording", async () => {
      stubFetch(makeOkResponse('{"stopReason":"MODEL_CONTEXT_WINDOW_EXCEEDED"}{"contextUsagePercentage":100}'));
      const error = await collect(streamKiro(makeRequest())).catch((thrown: unknown) => thrown);
      expect(error).toBeInstanceOf(KiroApiError);
      expect((error as KiroApiError).status).toBe(400);
      expect((error as KiroApiError).reasonCode).toBe("MODEL_CONTEXT_WINDOW_EXCEEDED");
    });

    it("types PAUSE_TURN with its own reason code", async () => {
      stubFetch(makeOkResponse('{"content":"partial"}{"stopReason":"PAUSE_TURN"}'));
      const error = await collect(streamKiro(makeRequest())).catch((thrown: unknown) => thrown);
      expect(error).toBeInstanceOf(KiroApiError);
      expect((error as KiroApiError).reasonCode).toBe("PAUSE_TURN");
    });

    it("surfaces a refusal without retrying and without handing over its tool calls", async () => {
      const fetchMock = stubFetch(
        makeOkResponse(
          '{"name":"read","toolUseId":"t1","input":"{}"}' +
            '{"stopReason":"CONTENT_FILTERED","stopDetails":{"reason":"synthetic"}}{"contextUsagePercentage":5}',
        ),
      );
      const events: KiroStreamEvent[] = [];
      await expect(
        (async () => {
          for await (const event of streamKiro(makeRequest())) events.push(event);
        })(),
      ).rejects.toThrow(/Kiro content filtered: .*synthetic/);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(events.some((e) => e.type === "tool_call_end")).toBe(false);
    });

    it("surfaces PAUSE_TURN without retrying", async () => {
      const fetchMock = stubFetch(makeOkResponse('{"content":"partial"}{"stopReason":"PAUSE_TURN"}'));
      await expect(collect(streamKiro(makeRequest()))).rejects.toThrow(/PAUSE_TURN/);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("still retries an empty END_TURN, which live Kiro sends on every turn", async () => {
      // Divergence from upstream #174, which treats any explicit stop as
      // authoritative for empty turns too: Kiro reports END_TURN on ordinary
      // turns, so that rule would retire the empty-response retry outright.
      vi.useFakeTimers();
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const fetchMock = stubFetch(
        makeOkResponse('{"stopReason":"END_TURN"}{"contextUsagePercentage":10}'),
        makeOkResponse('{"content":"Second time"}{"stopReason":"END_TURN"}{"contextUsagePercentage":10}'),
      );
      const events = await collectThroughBackoff(streamKiro(makeRequest()));

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(events.find((e) => e.type === "text_end")).toMatchObject({ text: "Second time" });
    });
  });

  it("merges metadataEvent frames so a later stopReason frame cannot erase token counts", async () => {
    // Every MetadataEvent field is optional; tokenUsage and stopReason may
    // arrive in separate frames.
    stubFetch(
      makeOkResponse(
        '{"content":"Hi"}' +
          '{"tokenUsage":{"uncachedInputTokens":500,"outputTokens":200,"totalTokens":700}}' +
          '{"stopReason":"END_TURN"}{"contextUsagePercentage":10}',
      ),
    );
    const events = await collect(streamKiro(makeRequest()));

    const usage = (
      events.find((e) => e.type === "usage") as {
        usage: { input: number; output: number; totalTokens: number };
      }
    ).usage;
    expect(usage.input).toBe(500);
    expect(usage.output).toBe(200);
    expect(usage.totalTokens).toBe(700);
    expect(events.find((e) => e.type === "done")).toMatchObject({ stopReason: "stop" });
  });

  it("surfaces a meteringEvent's credit count on the usage event", async () => {
    stubFetch(
      makeFramesResponse(
        concatMessages(
          encodeEventMessage({ content: "Hi" }),
          encodeEventMessage({ usage: 0.0658, unit: "credit", unitPlural: "credits" }),
          encodeEventMessage({ contextUsagePercentage: 10 }),
        ),
      ),
    );
    const events = await collect(streamKiro(makeRequest()));

    const usage = (events.find((e) => e.type === "usage") as { usage: { credits?: number; creditUnit?: string } })
      .usage;
    expect(usage.credits).toBe(0.0658);
    expect(usage.creditUnit).toBe("credit");
  });

  it("estimates a dollar value from the metering frame only when opted in", async () => {
    stubFetch(
      makeFramesResponse(
        concatMessages(
          encodeEventMessage({ content: "Hi" }),
          encodeEventMessage({ usage: 2, unit: "credit", unitPlural: "credits" }),
          encodeEventMessage({ contextUsagePercentage: 10 }),
        ),
      ),
    );
    const events = await collect(
      streamKiro(
        makeRequest({
          usageTracking: { ...KIRO_USAGE_TRACKING_DISABLED, estimateDollarValue: true, usdPerCredit: 0.04 },
        }),
      ),
    );

    const usage = (events.find((e) => e.type === "usage") as { usage: { cost: { total: number } } }).usage;
    expect(usage.cost.total).toBeCloseTo(0.08);
  });

  it("leaves the dollar cost untouched when tracking is off", async () => {
    stubFetch(
      makeFramesResponse(
        concatMessages(
          encodeEventMessage({ content: "Hi" }),
          encodeEventMessage({ usage: 2, unit: "credit", unitPlural: "credits" }),
          encodeEventMessage({ contextUsagePercentage: 10 }),
        ),
      ),
    );
    const events = await collect(streamKiro(makeRequest()));

    const usage = (events.find((e) => e.type === "usage") as { usage: { cost: { total: number } } }).usage;
    expect(usage.cost.total).toBe(0);
  });

  it("puts the credits-derived cache read on the usage event the host sees", async () => {
    stubFetch(
      makeFramesResponse(
        concatMessages(
          encodeEventMessage({ content: "Hi" }),
          encodeEventMessage({ usage: 0.07183, unit: "credit", unitPlural: "credits" }),
          encodeEventMessage({ contextUsagePercentage: 3.2794 }),
        ),
      ),
    );
    const model = makeModel({ id: "claude-sonnet-5-5", contextWindow: 1_000_000, rateMultiplier: 1.3 });
    const events = await collect(streamKiro(makeRequest({ model })));

    const usage = (
      events.find((e) => e.type === "usage") as {
        usage: { input: number; output: number; totalTokens: number; cacheRead?: number; cacheDerived?: string };
      }
    ).usage;
    expect(usage.cacheDerived).toBe("credits");
    expect(usage.cacheRead).toBeGreaterThan(32794 * 0.99);
    expect(usage.input + (usage.cacheRead ?? 0)).toBe(32794);
    expect(usage.totalTokens).toBe(32794 + usage.output);
  });

  it("leaves the cache unreported when the model's pricing was never measured", async () => {
    stubFetch(
      makeFramesResponse(
        concatMessages(
          encodeEventMessage({ content: "Hi" }),
          encodeEventMessage({ usage: 0.07183, unit: "credit", unitPlural: "credits" }),
          encodeEventMessage({ contextUsagePercentage: 3.2794 }),
        ),
      ),
    );
    const model = makeModel({ id: "gpt-5-6-terra", contextWindow: 1_000_000, rateMultiplier: 1 });
    const events = await collect(streamKiro(makeRequest({ model })));

    const usage = (events.find((e) => e.type === "usage") as { usage: { cacheRead?: number; cacheDerived?: string } })
      .usage;
    expect(usage.cacheRead).toBeUndefined();
    expect(usage.cacheDerived).toBeUndefined();
  });

  it("estimates a repeated prompt as a cache read on the second turn of a session", async () => {
    stubFetch(
      makeOkResponse('{"content":"one"}{"tokenUsage":{"uncachedInputTokens":500,"outputTokens":100}}'),
      makeOkResponse('{"content":"two"}{"tokenUsage":{"uncachedInputTokens":500,"outputTokens":50}}'),
    );
    const tracking = { ...KIRO_USAGE_TRACKING_DISABLED, estimateCacheUsage: true };

    await collect(streamKiro(makeRequest({ sessionId: "sess-1", usageTracking: tracking })));
    const events = await collect(streamKiro(makeRequest({ sessionId: "sess-1", usageTracking: tracking })));

    const usage = (
      events.find((e) => e.type === "usage") as {
        usage: { input: number; cacheRead?: number; cacheEstimated?: boolean };
      }
    ).usage;
    expect(usage.cacheRead).toBe(500);
    expect(usage.cacheEstimated).toBe(true);
    expect(usage.input).toBe(0);
  });
});

describe("streamKiro — degenerate responses", () => {
  it("strips a Continue echo instead of retrying when the host cannot unsay blocks", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetchMock = stubFetch(makeOkResponse('{"content":"Continue"}{"contextUsagePercentage":10}'));
    const events = await collect(streamKiro(makeRequest({ canDiscardEmittedBlocks: false })));

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(events.some((e) => e.type === "reset")).toBe(false);
    expect(events.find((e) => e.type === "text_end")).toMatchObject({ text: "" });
    expect(events.find((e) => e.type === "done")).toMatchObject({ stopReason: "stop" });
  });

  it("retries an echo loop and announces the discard when the host can drop blocks", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetchMock = stubFetch(
      makeOkResponse('{"content":"Continue"}{"contextUsagePercentage":10}'),
      makeOkResponse('{"content":"Real answer"}{"contextUsagePercentage":10}'),
    );
    const events = await collectThroughBackoff(streamKiro(makeRequest({ canDiscardEmittedBlocks: true })));

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(events.some((e) => e.type === "reset")).toBe(true);
    expect(events.find((e) => e.type === "text_end")).toMatchObject({ text: "Real answer" });
  });

  it("keeps block indexes moving forward across a reset", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    stubFetch(
      makeOkResponse('{"content":"Continue"}{"contextUsagePercentage":10}'),
      makeOkResponse('{"content":"Real answer"}{"contextUsagePercentage":10}'),
    );
    const events = await collectThroughBackoff(streamKiro(makeRequest({ canDiscardEmittedBlocks: true })));

    const resetAt = events.findIndex((e) => e.type === "reset");
    const before = events
      .slice(0, resetAt)
      .filter((e): e is Extract<KiroStreamEvent, { index: number }> => "index" in e);
    const after = events.slice(resetAt).filter((e): e is Extract<KiroStreamEvent, { index: number }> => "index" in e);
    expect(Math.min(...after.map((e) => e.index))).toBeGreaterThan(Math.max(...before.map((e) => e.index)));
  });

  it("retries a 200 that carried no content at all, then settles on a normal stop", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetchMock = stubFetch(
      makeOkResponse('{"contextUsagePercentage":10}'),
      makeOkResponse('{"content":"Second time"}{"contextUsagePercentage":10}'),
    );
    const events = await collectThroughBackoff(streamKiro(makeRequest()));

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(events.find((e) => e.type === "text_end")).toMatchObject({ text: "Second time" });
    expect(events.find((e) => e.type === "done")).toMatchObject({ stopReason: "stop" });
  });

  it("attaches a terminal errorMessage once empty responses exhaust the budget", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    // maxRetries = 3, so the turn ends after four empty attempts.
    stubFetch(...Array.from({ length: 4 }, () => makeOkResponse('{"contextUsagePercentage":10}')));
    const events = await collectThroughBackoff(streamKiro(makeRequest()));

    const done = events.find((e) => e.type === "done") as { errorMessage?: string };
    expect(done.errorMessage).toMatch(/no text and no tool calls/);
    expect(done.errorMessage).not.toMatch(/\b(429|500|502|503|504)\b/);
  });

  it("attaches a terminal errorMessage when the echo loop persists", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    stubFetch(
      ...Array.from({ length: 4 }, () => makeOkResponse('{"content":"Continue"}{"contextUsagePercentage":10}')),
    );
    const events = await collectThroughBackoff(streamKiro(makeRequest({ canDiscardEmittedBlocks: true })));

    const done = events.find((e) => e.type === "done") as { errorMessage?: string };
    expect(done.errorMessage).toMatch(/echoed its own continuation prompt/);
    expect(done.errorMessage).not.toMatch(/\b(429|500|502|503|504)\b/);
    expect(events.find((e) => e.type === "text_end")).toMatchObject({ text: "" });
  });
});

describe("streamKiro — transport errors", () => {
  it("throws on a 400 that carries no retryable marker", async () => {
    stubFetch(makeErrorResponse(400, '{"message":"Improperly formed request"}', "Bad Request"));
    await expect(collect(streamKiro(makeRequest()))).rejects.toThrow(/Kiro API error: 400/);
  });

  it("does not mistake a malformed-request 400 for a context overflow", async () => {
    stubFetch(makeErrorResponse(400, '{"message":"Improperly formed request"}', "Bad Request"));
    await expect(collect(streamKiro(makeRequest()))).rejects.not.toThrow(/context_length_exceeded/);
  });

  it("phrases a 413 so a host's overflow detector recognizes it", async () => {
    stubFetch(makeErrorResponse(413, "Request entity too large", "Payload Too Large"));
    await expect(collect(streamKiro(makeRequest()))).rejects.toThrow(/context_length_exceeded/);
  });

  it("does not retry a 413", async () => {
    const fetchMock = stubFetch(makeErrorResponse(413, "Request entity too large", "Payload Too Large"));
    await expect(collect(streamKiro(makeRequest()))).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("keeps a quota marker out of the status channel so an outer auto-retry does not fire", async () => {
    stubFetch(makeErrorResponse(429, '{"reason":"MONTHLY_REQUEST_COUNT"}', "Too Many Requests"));
    const error = await collect(streamKiro(makeRequest())).catch((e: Error) => e);

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain("MONTHLY_REQUEST_COUNT");
    expect((error as Error).message).not.toContain("429");
  });

  it("retries transient capacity pressure without spending the outer retry budget", async () => {
    vi.useFakeTimers();
    const originalDelay = capacityRetryConfig.baseDelayMs;
    capacityRetryConfig.baseDelayMs = 10;
    try {
      const fetchMock = stubFetch(
        makeErrorResponse(429, '{"reason":"INSUFFICIENT_MODEL_CAPACITY"}', "Too Many Requests"),
        makeOkResponse(TEXT_ONLY),
      );
      const events = await collectThroughBackoff(streamKiro(makeRequest()));

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(events.find((e) => e.type === "done")).toMatchObject({ stopReason: "stop" });
    } finally {
      capacityRetryConfig.baseDelayMs = originalDelay;
    }
  });

  it("gives up on capacity pressure once the budget is exhausted", async () => {
    vi.useFakeTimers();
    const originalDelay = capacityRetryConfig.baseDelayMs;
    capacityRetryConfig.baseDelayMs = 10;
    try {
      const responses = Array.from({ length: capacityRetryConfig.maxRetries + 1 }, () =>
        makeErrorResponse(429, '{"reason":"INSUFFICIENT_MODEL_CAPACITY"}', "Too Many Requests"),
      );
      const fetchMock = stubFetch(...responses);
      await expect(collectThroughBackoff(streamKiro(makeRequest()))).rejects.toThrow(/INSUFFICIENT_MODEL_CAPACITY/);
      expect(fetchMock).toHaveBeenCalledTimes(capacityRetryConfig.maxRetries + 1);
    } finally {
      capacityRetryConfig.baseDelayMs = originalDelay;
    }
  });

  it("throws when a successful response carries no body", async () => {
    stubFetch({ ok: true, body: null } as unknown as Response);
    await expect(collect(streamKiro(makeRequest()))).rejects.toThrow(/No response body/);
  });

  it("surfaces the caller's abort reason", async () => {
    const controller = new AbortController();
    controller.abort(new Error("caller went away"));
    const fetchMock = stubFetch(makeOkResponse(TEXT_ONLY));

    await expect(collect(streamKiro(makeRequest({ signal: controller.signal })))).rejects.toThrow("caller went away");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("streamKiro — exception frames and typed errors", () => {
  it("retries a mid-stream exception frame and announces the discard", async () => {
    vi.useFakeTimers();
    const fetchMock = stubFetch(
      makeFramesResponse(
        concatMessages(
          encodeEventMessage({ content: "partial " }),
          encodeExceptionMessage("throttlingError", {
            message: "Too many requests",
            reason: "INSUFFICIENT_MODEL_CAPACITY",
            retryAfterMilliseconds: 4500,
          }),
        ),
      ),
      makeOkResponse(TEXT_ONLY),
    );
    const events = await collectThroughBackoff(streamKiro(makeRequest({ canDiscardEmittedBlocks: true })));

    expect(fetchMock).toHaveBeenCalledTimes(2);
    // The abandoned attempt's partial text is retracted via the reset marker.
    expect(events.some((e) => e.type === "reset")).toBe(true);
    expect(events.find((e) => e.type === "text_end")).toMatchObject({ text: "Hi" });
    expect(events.find((e) => e.type === "done")).toMatchObject({ stopReason: "stop" });
  });

  it("surfaces the exception class after the retry budget is spent", async () => {
    vi.useFakeTimers();
    stubFetch(
      ...Array.from({ length: 4 }, () =>
        makeFramesResponse(encodeExceptionMessage("throttlingError", { message: "slow down" })),
      ),
    );
    await expect(collectThroughBackoff(streamKiro(makeRequest()))).rejects.toThrow(/ThrottlingException/);
  });

  it("accepts the exception class name as the :exception-type token", async () => {
    vi.useFakeTimers();
    const fetchMock = stubFetch(
      makeFramesResponse(encodeRawExceptionMessage("ServiceUnavailableException", { message: "down" })),
      makeOkResponse(TEXT_ONLY),
    );
    const events = await collectThroughBackoff(streamKiro(makeRequest()));

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(events.find((e) => e.type === "done")).toMatchObject({ stopReason: "stop" });
  });

  it("throws a KiroApiError carrying status and reasonCode on a terminal HTTP failure", async () => {
    stubFetch(makeErrorResponse(429, '{"reason":"MONTHLY_REQUEST_COUNT"}', "Too Many Requests"));
    const error = await collect(streamKiro(makeRequest())).catch((e: Error) => e);

    expect(error).toBeInstanceOf(KiroApiError);
    const apiError = error as KiroApiError;
    expect(apiError.status).toBe(429);
    expect(apiError.reasonCode).toBe("MONTHLY_REQUEST_COUNT");
    expect(apiError.providerAttempts).toEqual({ credentialRefresh: 0, capacity: 0 });
  });
});

describe("streamKiro — endpoint selection", () => {
  it("routes the runtime call to the profile ARN's region, not the model's", async () => {
    const fetchMock = stubFetch(makeOkResponse(TEXT_ONLY));
    // ListAvailableProfiles probes across regions, so an SSO login in one
    // region can legitimately resolve a profile owned by another.
    const profileArn = "arn:aws:codewhisperer:eu-central-1:111111111111:profile/in-eu";
    await collect(streamKiro(makeRequest({ model: makeModel({ profileArn }) })));

    const [url] = fetchMock.mock.calls[0] as [string];
    expect(url).toContain("runtime.eu-central-1.kiro.dev");
  });

  it("retries when no first token arrives within the model's deadline", async () => {
    vi.useFakeTimers();
    const hanging = {
      ok: true,
      body: {
        getReader: () => ({
          read: () => new Promise(() => {}),
          releaseLock: () => {},
          cancel: async () => {},
        }),
        cancel: async () => {},
      },
    } as unknown as Response;
    const fetchMock = stubFetch(hanging, makeOkResponse(TEXT_ONLY));
    const events = await collectThroughBackoff(
      streamKiro(makeRequest({ model: makeModel({ firstTokenTimeout: 50 }) })),
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(events.find((e) => e.type === "done")).toMatchObject({ stopReason: "stop" });
  });
});

describe("streamKiro — empty input, network failure, and abort", () => {
  it("sends the placeholder when the conversation is empty", async () => {
    const fetchMock = stubFetch(makeOkResponse(TEXT_ONLY));
    await collect(streamKiro(makeRequest({ messages: [], systemPrompt: "" })));
    expect(userInputMessage(fetchMock).content).toBe(EMPTY_CONTENT_PLACEHOLDER);
  });

  it("treats whitespace-only user text as an empty turn", async () => {
    const fetchMock = stubFetch(makeOkResponse(TEXT_ONLY));
    const messages: KiroMessage[] = [{ role: "user", content: [{ type: "text", text: "  \n" }] }];
    await collect(streamKiro(makeRequest({ messages, systemPrompt: "" })));
    expect(userInputMessage(fetchMock).content).toBe(EMPTY_CONTENT_PLACEHOLDER);
  });

  it("retries a network failure and succeeds when the next attempt connects", async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new TypeError("fetch failed"), { cause: new Error("other side closed") }))
      .mockResolvedValueOnce(makeOkResponse(TEXT_ONLY));
    vi.stubGlobal("fetch", fetchMock);
    const done = collect(streamKiro(makeRequest()));
    await vi.advanceTimersByTimeAsync(10_000);
    await done;
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("reports the cause after the network retry budget is spent", async () => {
    vi.useFakeTimers();
    const cause = Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" });
    const fetchMock = vi.fn().mockRejectedValue(Object.assign(new TypeError("fetch failed"), { cause }));
    vi.stubGlobal("fetch", fetchMock);
    const result = collect(streamKiro(makeRequest()));
    const assertion = expect(result).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof KiroTransportError &&
        /after 4 attempts: fetch failed: other side closed \(UND_ERR_SOCKET\)/.test(error.message) &&
        error.cause !== undefined,
    );
    await vi.advanceTimersByTimeAsync(60_000);
    await assertion;
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("does not retry a network failure caused by the caller's abort", async () => {
    const controller = new AbortController();
    const fetchMock = vi.fn().mockImplementation(async () => {
      controller.abort(new Error("stop now"));
      throw new TypeError("fetch failed");
    });
    vi.stubGlobal("fetch", fetchMock);
    await expect(collect(streamKiro(makeRequest({ signal: controller.signal })))).rejects.toThrow(/fetch failed/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("aborts during the empty-response backoff instead of sending another request", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const controller = new AbortController();
    const fetchMock = stubFetch(
      makeOkResponse('{"contextUsagePercentage":10}'),
      makeOkResponse('{"content":"should not send"}'),
    );
    const iterator = streamKiro(makeRequest({ signal: controller.signal }))[Symbol.asyncIterator]();
    for (;;) {
      const step = iterator.next();
      let settled = false;
      step.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      for (let tick = 0; tick < 20 && !settled; tick++) {
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(0);
      }
      if (!settled) {
        controller.abort(new Error("stop now"));
        await expect(step).rejects.toThrow("stop now");
        break;
      }
      const result = await step;
      if (result.done) throw new Error("stream finished before the backoff");
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("throws the caller reason while a later frame is still in flight", async () => {
    const controller = new AbortController();
    const frames = encodeBody(TEXT_ONLY);
    let release: (() => void) | undefined;
    const stream = new ReadableStream<Uint8Array>({
      start(streamController) {
        streamController.enqueue(frames);
      },
      pull() {
        return new Promise((resolve) => {
          release = resolve;
        });
      },
      cancel() {
        release?.();
      },
    });
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, body: stream, status: 200 });
    vi.stubGlobal("fetch", fetchMock);
    const iterator = streamKiro(makeRequest({ signal: controller.signal }))[Symbol.asyncIterator]();
    const events: KiroStreamEvent[] = [];
    for (;;) {
      const pending = iterator.next();
      const winner = await Promise.race([
        pending.then((result) => ({ settled: true as const, result })),
        new Promise<{ settled: false }>((resolve) => setTimeout(() => resolve({ settled: false }), 50)),
      ]);
      if (!winner.settled) {
        controller.abort(new Error("user stop"));
        await expect(pending).rejects.toThrow("user stop");
        break;
      }
      if (winner.result.done) throw new Error("stream ended before the caller aborted");
      events.push(winner.result.value);
    }
    expect(events.map((event) => event.type)).toContain("start");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
