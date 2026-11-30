// ABOUTME: Direct client for the Qoder model server's signed agent SSE wire.
// The host owns the tool loop: this process only streams and reports tool calls.

import { randomUUID } from "node:crypto";
import { recordUsage } from "../../util/index.js";
import { qoderConfigDir, type ResolvedQoderAuth, requireQoderAuth } from "./auth.js";
import { QODER_DEFAULT_CONTEXT_WINDOW, QODER_DEFAULT_MAX_TOKENS, resolveQoderModelSpec } from "./catalog.js";
import {
  QODER_LOGIN_MESSAGE,
  QODER_MODEL_BUSY_CODE,
  QoderApiError,
  QoderAuthError,
  QoderModelBusyError,
} from "./errors.js";
import { toQoderWireMessages } from "./prompt.js";
import { createWireReduceState, finishWireReduce, reduceWireChunk } from "./reduce.js";
import { qoderSessionId } from "./session.js";
import { type QoderSigningIdentity, readQoderSigningIdentity, signQoderInferRequest } from "./store.js";
import type { QoderEffort, QoderMessage, QoderStreamEvent, QoderTool } from "./types.js";

export interface StreamQoderOptions {
  model: string;
  messages: readonly QoderMessage[];
  systemPrompt?: string;
  tools?: readonly QoderTool[];
  effort?: QoderEffort;
  sessionId?: string;
  signal?: AbortSignal;
  cwd?: string;
  auth?: ResolvedQoderAuth;
  fetchImpl?: typeof fetch;
  endpoint?: string;
}

/** Cosy-Version the live qodercli 1.1.83 signer puts on infer requests. */
export const QODER_WIRE_VERSION = "1.1.83";
const QODER_INFER_ORIGIN = "https://api2.qoder.sh";
const ANONYMOUS_SIGNING_IDENTITY: QoderSigningIdentity = {
  machineId: "00000000-0000-0000-0000-000000000000",
  userInfoJson: JSON.stringify({ uid: "", encrypt_user_info: "", key: "" }),
};
const RETRY_DELAYS_MS = [200, 500];

/** Inference origin. `prepareInferRequest` rewrites it onto the agent SSE path. */
export function qoderWireUrl(host: string | undefined, endpoint?: string): string {
  const direct = endpoint?.trim();
  if (direct) return originOf(direct);
  const override = host?.trim();
  if (!override) return QODER_INFER_ORIGIN;
  if (override.startsWith("http://") || override.startsWith("https://")) return originOf(override);
  return `https://${override}`;
}

function originOf(value: string): string {
  try {
    return new URL(value).origin;
  } catch {
    return value;
  }
}

function aborted(): Error {
  const error = new Error("This operation was aborted");
  error.name = "AbortError";
  return error;
}

/** `minimal`/`xhigh` are bridge spellings; the server only knows `low`..`max`. */
function wireEffort(effort: QoderEffort): string {
  if (effort === "minimal") return "low";
  if (effort === "xhigh") return "max";
  return effort;
}

function machineOs(): string {
  const arch = process.arch === "arm64" ? "aarch64" : process.arch;
  return `${arch}_${process.platform}`;
}

function toWireTool(tool: QoderTool): Record<string, unknown> {
  return {
    type: "function",
    function: {
      name: tool.name,
      description: tool.description || tool.name,
      parameters: tool.parameters,
      ...(tool.strict === true ? { strict: true } : {}),
    },
  };
}

interface QoderRequestBody {
  payload: Record<string, unknown>;
  requestId: string;
}

function lastUserText(messages: readonly QoderMessage[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== "user") continue;
    const lines: string[] = [];
    for (const part of message.content) {
      if (part.type === "text" && part.text) lines.push(part.text);
    }
    if (lines.length > 0) return lines.join("\n");
  }
  return "";
}

function buildRequestBody(options: StreamQoderOptions, sessionId: string | undefined): QoderRequestBody {
  const requestId = randomUUID();
  const spec = resolveQoderModelSpec(options.model);
  const text = lastUserText(options.messages);
  const maxTokens = spec?.maxTokens ?? QODER_DEFAULT_MAX_TOKENS;
  const payload: Record<string, unknown> = {
    request_id: requestId,
    chat_record_id: requestId,
    request_set_id: randomUUID(),
    session_id: sessionId,
    source_session_id: sessionId,
    stream: true,
    chat_task: "FREE_INPUT",
    is_reply: true,
    is_retry: false,
    source: 1,
    version: "3",
    agent_id: "agent_common",
    aliyun_user_type: "",
    chat_context: {
      text,
      features: [],
      extra: {
        context: [],
        modelConfig: { key: options.model, is_reasoning: spec?.reasoning === true },
        originalContent: text,
      },
      chatPrompt: "",
      imageUrls: null,
    },
    session_type: "qodercli",
    task_id: "common",
    system: options.systemPrompt ?? "",
    messages: toQoderWireMessages(options.messages, options.systemPrompt),
    tools: options.tools?.map(toWireTool) ?? [],
    parameters: {
      max_tokens: maxTokens,
      ...(options.effort ? { enable_thinking: true, reasoning_effort: wireEffort(options.effort) } : {}),
    },
    model_config: {
      key: options.model,
      display_name: spec?.name ?? options.model,
      model: "",
      is_vl: spec?.input.includes("image") === true,
      is_reasoning: spec?.reasoning === true,
      max_input_tokens: spec?.contextWindow ?? QODER_DEFAULT_CONTEXT_WINDOW,
      source: "system",
      format: "openai",
      api_key: "",
      url: "",
    },
  };
  return { payload, requestId };
}

async function delay(ms: number, signal?: AbortSignal): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    const onAbort = () => {
      cleanup();
      reject(aborted());
    };
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function postWithRetry(
  fetchImpl: typeof fetch,
  url: string,
  headers: Record<string, string>,
  body: string,
  signal?: AbortSignal,
): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fetchImpl(url, {
        method: "POST",
        headers,
        body,
        signal,
      });
    } catch (error) {
      // Retry only the pre-stream window: once a response exists the caller
      // may already be reading events, and a replay could double-charge.
      if (signal?.aborted || attempt >= RETRY_DELAYS_MS.length) {
        if (error instanceof Error && error.name === "AbortError") throw error;
        throw new QoderApiError(
          `Qoder model server unreachable: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      await delay(RETRY_DELAYS_MS[attempt], signal);
    }
  }
}

async function responseError(response: Response): Promise<Error> {
  let detail = "";
  try {
    detail = (await response.text()).slice(0, 500);
  } catch {
    // body already consumed or unreadable — the status line still stands
  }
  const suffix = detail ? `: ${detail}` : "";
  if (response.status === 401 || response.status === 403) {
    return new QoderAuthError(`${QODER_LOGIN_MESSAGE} (HTTP ${response.status}${suffix})`);
  }
  return new QoderApiError(`Qoder model server returned HTTP ${response.status}${suffix}`);
}

const MODEL_BUSY_DEFAULT_RETRY_MS = 2000;
const MODEL_BUSY_MAX_DEPTH = 4;

/**
 * The busy reply nests: the envelope body is `{code:"403",message:"<json>"}`,
 * whose message is `{code:"10605",message:"<queue status json>"}`, and the
 * queue status carries `retryAfterSeconds`. Walk the `message` chain and
 * return the wait when any level has the busy code.
 */
function modelBusyRetryMs(body: unknown): number | undefined {
  let busy = false;
  let retryAfterMs: number | undefined;
  let layer = body;
  for (let depth = 0; depth < MODEL_BUSY_MAX_DEPTH && layer && typeof layer === "object"; depth++) {
    const record = layer as Record<string, unknown>;
    if (String(record.code) === QODER_MODEL_BUSY_CODE) busy = true;
    const seconds = record.retryAfterSeconds;
    if (typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0)
      retryAfterMs = Math.ceil(seconds * 1000);
    if (typeof record.message !== "string") break;
    try {
      layer = JSON.parse(record.message);
    } catch {
      break;
    }
  }
  return busy ? (retryAfterMs ?? MODEL_BUSY_DEFAULT_RETRY_MS) : undefined;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The agent SSE wraps each OpenAI chunk in `{body, statusCodeValue}`. */
function unwrapWireChunk(chunk: unknown): unknown {
  if (!chunk || typeof chunk !== "object" || Array.isArray(chunk)) return chunk;
  const record = chunk as Record<string, unknown>;
  if (typeof record.statusCodeValue !== "number" || typeof record.body !== "string") return chunk;
  if (record.statusCodeValue !== 200) {
    const parsedBody = parseJson(record.body);
    // A busy model is a queue signal, not a permission error, even though the
    // envelope arrives as FORBIDDEN. The host retries on this error's text.
    const busyMs = modelBusyRetryMs(parsedBody);
    if (busyMs !== undefined) throw new QoderModelBusyError(busyMs);
    const message = (parsedBody as { message?: unknown } | null | undefined)?.message;
    const detail = typeof message === "string" ? message.slice(0, 200) : "";
    const status = typeof record.statusCode === "string" ? record.statusCode : String(record.statusCodeValue);
    // The server names an oversized body PAYLOAD_TOO_LARGE. Phrase it as a
    // context overflow so a host that compacts on that wording retries smaller.
    if (status === "PAYLOAD_TOO_LARGE") {
      throw new QoderApiError(
        `Qoder prompt is too long for this model's context window (${status}${detail ? `: ${detail}` : ""})`,
      );
    }
    throw new QoderApiError(`Qoder model server rejected the request (${status}${detail ? `: ${detail}` : ""})`);
  }
  return parseJson(record.body);
}

/**
 * Control characters the model server injects into frames when it wraps a long
 * payload. A wrap can land inside a JSON string (`"dfmodel"` → `"d\nfmodel"`),
 * which is invalid JSON and used to make the whole frame get dropped, losing
 * model text and tool-call fragments. Inside a string a raw control character
 * is never legal, and between tokens it is only whitespace, so removing them
 * from the wire text repairs the frame without changing what it means.
 */
const RAW_CONTROL_CHARS = /\p{Cc}/gu;

/**
 * JSON payloads from the SSE stream, one per `data:` prefix. The server
 * sometimes emits a raw newline inside a JSON value, so frames cannot be
 * split on line endings: each payload is scanned as one balanced JSON value
 * and `[DONE]` is passed through as the end sentinel.
 */
async function* sseData(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  let pos = 0;
  let collecting = false;
  let valueStart = 0;
  let depth = 0;
  let inString = false;
  let escaped = false;

  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true }).replace(RAW_CONTROL_CHARS, "");
    while (pos < buffer.length) {
      if (!collecting) {
        const index = buffer.indexOf("data:", pos);
        if (index === -1) {
          // Keep a tail so a prefix split across chunks is still found.
          buffer = buffer.slice(Math.max(pos, buffer.length - 5));
          pos = 0;
          break;
        }
        pos = index + 5;
        if (buffer[pos] === " ") pos += 1;
        if (buffer.startsWith("[DONE]", pos)) {
          buffer = buffer.slice(pos + 6);
          pos = 0;
          yield "[DONE]";
          continue;
        }
        collecting = true;
        valueStart = pos;
        depth = 0;
        inString = false;
        escaped = false;
        continue;
      }
      const ch = buffer[pos];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
      } else if (ch === '"') {
        inString = true;
      } else if (ch === "{" || ch === "[") {
        depth += 1;
      } else if (ch === "}" || ch === "]") {
        depth -= 1;
        if (depth <= 0) {
          yield buffer.slice(valueStart, pos + 1);
          buffer = buffer.slice(pos + 1);
          pos = 0;
          collecting = false;
          continue;
        }
      }
      pos += 1;
    }
  }
  if (collecting) {
    const tail = buffer.slice(valueStart).trim();
    if (tail) yield tail;
  }
}

async function* streamQoderResponse(options: StreamQoderOptions): AsyncGenerator<QoderStreamEvent> {
  if (options.signal?.aborted) throw aborted();
  const auth = options.auth ?? requireQoderAuth();
  if (!auth.token) throw new QoderAuthError(QODER_LOGIN_MESSAGE);
  const sessionId = qoderSessionId(options.sessionId);
  const { payload } = buildRequestBody(options, sessionId);
  if ((payload.messages as unknown[]).length === 0) throw new QoderApiError("Qoder prompt is empty");

  const fetchImpl = options.fetchImpl ?? fetch;
  const body = JSON.stringify(payload);
  const origin = qoderWireUrl(process.env.QODER_MODEL_SERVER_HOST, options.endpoint);
  const identity = readQoderSigningIdentity(qoderConfigDir()) ?? ANONYMOUS_SIGNING_IDENTITY;
  const signed = signQoderInferRequest(origin, body, options.model, "system", identity, QODER_WIRE_VERSION);
  const headers = { ...signed.headers };
  if (!Object.keys(headers).some((name) => name.toLowerCase() === "cosy-machineos")) {
    headers["Cosy-MachineOS"] = machineOs();
  }
  const response = await postWithRetry(fetchImpl, signed.url, headers, signed.body, options.signal);
  if (!response.ok) throw await responseError(response);
  if (!response.body) throw new QoderApiError("Qoder model server returned an empty body");

  const state = createWireReduceState();
  try {
    for await (const data of sseData(response.body)) {
      if (options.signal?.aborted) throw aborted();
      if (data === "[DONE]") break;
      let chunk: unknown;
      try {
        chunk = unwrapWireChunk(JSON.parse(data));
      } catch (error) {
        if (error instanceof QoderApiError) throw error;
        continue;
      }
      if (chunk === undefined) continue;
      for (const event of reduceWireChunk(state, chunk)) yield event;
    }
    for (const event of finishWireReduce(state)) yield event;
  } finally {
    // Leaving early (tool handoff, host abort) must not hold the socket.
    try {
      await response.body.cancel();
    } catch {
      // already closed
    }
  }
}

export function streamQoder(options: StreamQoderOptions): AsyncGenerator<QoderStreamEvent> {
  const contextWindow = resolveQoderModelSpec(options.model)?.contextWindow ?? QODER_DEFAULT_CONTEXT_WINDOW;
  return recordUsage(streamQoderResponse(options), {
    vendor: "qoder",
    model: options.model,
    contextWindow,
    effort: options.effort,
    sessionId: options.sessionId,
  });
}
