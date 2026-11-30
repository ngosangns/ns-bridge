// ABOUTME: Failures from the Qoder SDK / qodercli integration.

export const QODER_LOGIN_MESSAGE = "No Qoder session found. Run `qodercli login`, or set QODER_PERSONAL_ACCESS_TOKEN.";

export class QoderAuthError extends Error {
  constructor(message = QODER_LOGIN_MESSAGE) {
    super(message);
    this.name = "QoderAuthError";
  }
}

export class QoderApiError extends Error {
  readonly code?: string;

  constructor(message: string, code?: string) {
    super(message);
    this.name = "QoderApiError";
    this.code = code;
  }
}

/** Server code for "model busy, queued"; qodercli maps it to `modelQueued`. */
export const QODER_MODEL_BUSY_CODE = "10605";

/**
 * The model server asked the client to come back later. This is a queue signal,
 * not a permission error, and the retry belongs to the host's own retry loop.
 *
 * The message wording is the contract with those loops. Pi and OMP classify by
 * text: `service temporarily unavailable` marks it transient in both, and the
 * `Please retry in Ns` and `retry-after-ms=N` forms carry the wait. It names no
 * HTTP status and no auth word (`forbidden`, `403`), which OMP reads as an auth
 * failure that is never retried.
 */
export class QoderModelBusyError extends QoderApiError {
  constructor(readonly retryAfterMs: number) {
    super(
      `Qoder model is busy and could not complete the request: service temporarily unavailable. Please retry in ${retryAfterMs / 1000}s (retry-after-ms=${retryAfterMs})`,
      QODER_MODEL_BUSY_CODE,
    );
    this.name = "QoderModelBusyError";
  }
}
