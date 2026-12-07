/**
 * Tell a Pi-family host's user that a newer ns-bridge exists.
 *
 * The check runs on `session_start`, in the background, and only for a bundle
 * built by `scripts/build.mjs` (it bakes the version in). A checkout or a test
 * run has no baked version and stays silent. Pi and OMP share this code; DSH has
 * no `ctx.ui.notify`, so its banner lives in `adapters/dsh/update`.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { checkForUpdate, isGlobalInstall, type UpdateNotice } from "./util/index.js";

/** Replaced by esbuild with the package version. Absent when the file is not bundled. */
declare const __NS_BRIDGE_VERSION__: string | undefined;

export function bakedVersion(): string | undefined {
  return typeof __NS_BRIDGE_VERSION__ === "string" ? __NS_BRIDGE_VERSION__ : undefined;
}

/** Version in the manifest beside the bundle (`dist/hosts/<host>/package.json`); newer than the baked one after an update. */
export function manifestVersion(bundleUrl: string): string | undefined {
  try {
    const manifest = new URL("../package.json", bundleUrl);
    const parsed = JSON.parse(readFileSync(fileURLToPath(manifest), "utf8")) as { version?: unknown };
    return typeof parsed.version === "string" ? parsed.version : undefined;
  } catch {
    return undefined;
  }
}

interface NoticeContext {
  hasUI?: boolean;
  ui?: { notify(message: string, type?: "info" | "warning" | "error"): void };
}

interface SessionStartApi {
  on(event: "session_start", handler: (event: unknown, ctx: NoticeContext) => unknown): void;
}

/** Subscribe the update check to `session_start`. The handler returns at once; the check runs behind it. */
export function registerUpdateNotice(pi: object, host: "Pi" | "OMP"): void {
  const running = bakedVersion();
  if (!running) return;
  (pi as SessionStartApi).on("session_start", (_event, ctx) => {
    if (!ctx.hasUI || !ctx.ui) return;
    const ui = ctx.ui;
    // A later notice (the background install finishing) can outlive this session's context.
    const notify = (notice: UpdateNotice): void => {
      try {
        ui.notify(notice.message, notice.level);
      } catch {
        // The session that owned the context is gone.
      }
    };
    const installed = manifestVersion(import.meta.url);
    void checkForUpdate({
      running,
      host,
      notify,
      global: isGlobalInstall(import.meta.url),
      ...(installed ? { installed } : {}),
    });
  });
}
