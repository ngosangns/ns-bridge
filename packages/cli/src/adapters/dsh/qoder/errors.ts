// ABOUTME: Maps a Qoder SDK failure onto the Harness LlmError taxonomy.

import { CONTEXT_WINDOW_EXCEEDED_CODE, isContextWindowExceededError, LlmError } from "@deepseek-ai/dsh-llm";
import {
  QODER_LOGIN_MESSAGE,
  QoderApiError,
  QoderAuthError,
  QoderModelBusyError,
} from "../../../vendors/qoder/index.js";

/** Classify a core failure so the harness loop can branch on `code`. */
export function toLlmError(error: unknown): LlmError {
  if (error instanceof LlmError) return error;
  const cause = error instanceof Error ? error : undefined;
  const message = cause?.message ?? String(error);
  if (cause?.name === "AbortError") return new LlmError(message, "ABORTED", { cause });

  const options = { cause };
  if (error instanceof QoderAuthError) return new LlmError(message, "AUTH", options);
  // The model server's queue is full. The core does not retry it: the Harness
  // does. Its default retry policy retries RATE_LIMIT and SERVER and no other
  // failure here, so OVERLOADED would end the turn. RATE_LIMIT also carries the
  // wait the server asked for.
  if (error instanceof QoderModelBusyError) {
    return new LlmError(message, "RATE_LIMIT", { ...options, providerRetryAfterMs: error.retryAfterMs });
  }
  // Compaction-basic retries only on this code. A generic HTTP 500 stays a
  // provider error so a real outage is not compacted and sent again.
  if (isContextWindowExceededError(message)) return new LlmError(message, CONTEXT_WINDOW_EXCEEDED_CODE, options);
  if (error instanceof QoderApiError) return new LlmError(message, "PROVIDER_ERROR", options);
  return new LlmError(message || QODER_LOGIN_MESSAGE, "PROVIDER_ERROR", options);
}
