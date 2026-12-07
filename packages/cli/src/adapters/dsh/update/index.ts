/**
 * The one DSH plugin that watches for a new ns-bridge.
 *
 * DSH has no server-side notify API, so the plugin has two halves. This half
 * runs the check in the background and answers `ns-bridge-update/getNotice`.
 * `client.js` (copied beside the bundle by scripts/build.mjs) polls that call
 * and draws the banner in the `shell.overlay` slot. It is separate from the five
 * `llm-*` bundles so a profile starts one check, not five.
 *
 * @module ns-dsh-update
 */

import type { Context } from "@deepseek-ai/cordis";
import { Remote, TypertRemoteService } from "@deepseek-ai/dsh-typert-protocol";
import { bakedVersion, manifestVersion } from "../../../host-update.js";
import { checkForUpdate, isGlobalInstall, type UpdateNotice } from "../../../util/index.js";

/** How often a long-running DSH asks again. The check itself caches its answer for a day. */
const RECHECK_MS = 60 * 60 * 1000;

/** Bumped when the payload shape changes, so an old client shows nothing instead of guessing. */
export const UPDATE_SCHEMA_VERSION = 1;

export interface UpdatePayload {
  schemaVersion: number;
  notice: { kind: string; level: string; version: string; message: string } | null;
}

export default class NsBridgeUpdateService extends TypertRemoteService {
  private notice: UpdateNotice | undefined;

  constructor(ctx: Context) {
    super(ctx, "nsBridgeUpdate", { namespace: "ns-bridge-update" });
    const running = bakedVersion();
    if (!running) return;
    const installed = manifestVersion(import.meta.url);
    const check = (): void => {
      void checkForUpdate({
        running,
        host: "DSH",
        reannounce: true,
        global: isGlobalInstall(import.meta.url),
        notify: (notice) => {
          this.notice = notice;
        },
        ...(installed ? { installed } : {}),
      });
    };
    ctx.effect(() => {
      check();
      const timer = setInterval(check, RECHECK_MS);
      timer.unref();
      return () => clearInterval(timer);
    }, "ns-bridge-update: background check");
  }

  /** The notice the banner shows, or `null`. Called by the client through the RPC gateway. */
  @Remote
  getNotice(): UpdatePayload {
    const notice = this.notice;
    return {
      schemaVersion: UPDATE_SCHEMA_VERSION,
      notice: notice
        ? { kind: notice.kind, level: notice.level, version: notice.version, message: notice.message }
        : null,
    };
  }
}
