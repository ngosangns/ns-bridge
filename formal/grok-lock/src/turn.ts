/**
 * Grok token refresh across processes. Harm guarded: two processes hold the
 * auth lock and both spend the single-use refresh token, which signs the user
 * out. Bounds: two processes at once; the lock starts stale.
 */
import { acquireFileLock } from "../../../packages/cli/src/util/file-lock.ts";
import { enter, holding, io, release } from "../fs.ts";

export const refresh = async () => {
  if (!(await acquireFileLock(io, "auth.lock"))) return;
  await enter();
  await release();
};

export const oneHolder = () => holding() <= 1;
