import { CONTEXT_WINDOW_EXCEEDED_CODE } from "@deepseek-ai/dsh-llm";
import { describe, expect, it } from "vitest";
import { toLlmError } from "../../../../src/adapters/dsh/qoder/errors.js";
import { QoderApiError, QoderModelBusyError } from "../../../../src/vendors/qoder/index.js";

describe("toLlmError", () => {
  it("classifies an oversized Qoder prompt as a context overflow", () => {
    const error = new QoderApiError(
      "Qoder prompt is too long for this model's context window (341139 bytes > 262144 bytes)",
    );
    expect(toLlmError(error).code).toBe(CONTEXT_WINDOW_EXCEEDED_CODE);
  });

  it("classifies a PAYLOAD_TOO_LARGE envelope as a context overflow", () => {
    const error = new QoderApiError(
      "Qoder prompt is too long for this model's context window (PAYLOAD_TOO_LARGE: Error in upstream response)",
    );
    expect(toLlmError(error).code).toBe(CONTEXT_WINDOW_EXCEEDED_CODE);
  });

  it("leaves the model server's generic HTTP 500 as a provider error", () => {
    const error = new QoderApiError('Qoder model server returned HTTP 500: {"error":"internal server error"}');
    expect(toLlmError(error).code).toBe("PROVIDER_ERROR");
  });

  it("classifies a busy model as a rate limit the Harness retries, and keeps the wait the server asked for", () => {
    const error = toLlmError(new QoderModelBusyError(2000));
    // The Harness retries only RATE_LIMIT, SERVER, TIMEOUT, TRANSPORT, and EMPTY_RESPONSE by default.
    expect(["RATE_LIMIT", "SERVER", "TIMEOUT", "TRANSPORT"]).toContain(error.code);
    expect(error.code).toBe("RATE_LIMIT");
    expect(error.failure.providerRetryAfterMs).toBe(2000);
  });
});
