// ABOUTME: Looks up the latest published ns-bridge and decides what a host should tell the user.
// ABOUTME: Host-free: adapters pass in how to notify. Network, disk, and spawn are injectable.

import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, realpathSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readJsonFile, writeJsonFileAtomic } from "./cache.js";

export const UPDATE_PACKAGE = "@ngosangns/ns-bridge";
const REGISTRY_URL = "https://registry.npmjs.org/@ngosangns%2fns-bridge/latest";

const FETCH_TIMEOUT_MS = 3_000;
/** The registry is asked at most this often. */
export const UPDATE_CHECK_TTL_MS = 24 * 60 * 60 * 1000;
/** A version that is only announced (not installed) is announced again after this long. */
const ANNOUNCE_TTL_MS = 24 * 60 * 60 * 1000;
/** After an automatic install of a version starts, the same version is not tried again for this long. */
const ATTEMPT_COOLDOWN_MS = 6 * 60 * 60 * 1000;
/** A lock older than this belongs to a process that died. */
const LOCK_STALE_MS = 10 * 60 * 1000;

/** `notify` shows a message. `auto` also installs in the background. `off` does nothing. */
export type UpdateMode = "notify" | "auto" | "off";
export const UPDATE_MODES: readonly UpdateMode[] = ["notify", "auto", "off"];

export type UpdateNoticeKind = "available" | "installing" | "installed" | "restart" | "failed";

export interface UpdateNotice {
  kind: UpdateNoticeKind;
  level: "info" | "warning";
  /** The version the message is about. */
  version: string;
  message: string;
}

interface UpdateState {
  checkedAt?: number;
  latest?: string;
  announced?: { version: string; at: number };
  attempt?: { version: string; at: number };
}

export interface UpdatePaths {
  /** `~/.ns-bridge/updates.json`: `{ "mode": "notify" | "auto" | "off" }`. */
  modeFile: string;
  state: string;
  lock: string;
  log: string;
}

export function updatePaths(home = homedir()): UpdatePaths {
  const root = join(home, ".ns-bridge");
  return {
    modeFile: join(root, "updates.json"),
    state: join(root, "update-state.json"),
    lock: join(root, "update.lock"),
    log: join(root, "logs", "update.log"),
  };
}

/** Numeric dotted compare. A pre-release suffix is ignored. */
export function compareVersions(left: string, right: string): number {
  const a = left.split(".").map((part) => Number.parseInt(part, 10));
  const b = right.split(".").map((part) => Number.parseInt(part, 10));
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const delta = (a[index] ?? 0) - (b[index] ?? 0);
    if (delta !== 0) return delta > 0 ? 1 : -1;
  }
  return 0;
}

export function parseUpdateMode(value: string | undefined): UpdateMode | undefined {
  const name = value?.trim().toLowerCase();
  if (name === "notify" || name === "auto" || name === "off") return name;
  if (name === "0" || name === "false" || name === "no") return "off";
  return undefined;
}

/**
 * Environment first, then the file, then `notify`. CI and `PI_OFFLINE` mean off:
 * a machine that cannot or should not reach the registry gets no check at all.
 */
export function resolveUpdateMode(env: NodeJS.ProcessEnv, paths: UpdatePaths): UpdateMode {
  const fromEnv = parseUpdateMode(env.NS_BRIDGE_UPDATE_CHECK);
  if (fromEnv) return fromEnv;
  if (env.CI || env.PI_OFFLINE) return "off";
  const file = readJsonFile<{ mode?: unknown }>(paths.modeFile);
  return parseUpdateMode(typeof file?.mode === "string" ? file.mode : undefined) ?? "notify";
}

export function writeUpdateMode(paths: UpdatePaths, mode: UpdateMode): void {
  writeJsonFileAtomic(paths.modeFile, { mode }, { pretty: true });
}

/** The latest published version, or `undefined` when the registry cannot be reached or answers oddly. */
export async function fetchLatestVersion(fetchImpl: typeof fetch = fetch): Promise<string | undefined> {
  try {
    const response = await fetchImpl(REGISTRY_URL, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: { accept: "application/json" },
    });
    if (!response.ok) return undefined;
    const body = (await response.json()) as { version?: unknown };
    return typeof body.version === "string" && /^\d+\.\d+\.\d+$/.test(body.version) ? body.version : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Run `npm install -g` for one version with output going to the log file.
 * Resolves with the exit code (127 when npm cannot start). The child is detached
 * and unreferenced, so it outlives a host that exits first.
 */
export function installLatest(version: string, logPath: string): Promise<number> {
  const { promise, resolve } = Promise.withResolvers<number>();
  let fd: number | undefined;
  try {
    mkdirSync(dirname(logPath), { recursive: true });
    fd = openSync(logPath, "a");
    const child = spawn("npm", ["install", "-g", `${UPDATE_PACKAGE}@${version}`], {
      detached: true,
      stdio: ["ignore", fd, fd],
      shell: process.platform === "win32",
    });
    child.once("error", () => resolve(127));
    child.once("exit", (code) => resolve(code ?? 1));
    child.unref();
  } catch {
    resolve(127);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  return promise;
}

/**
 * True when the running bundle sits inside an installed `@ngosangns/ns-bridge`,
 * not in a checkout a host linked to. A host may load the bundle through its own
 * symlink, so the real path decides.
 */
export function isGlobalInstall(bundleUrl: string): boolean {
  try {
    const real = realpathSync(fileURLToPath(bundleUrl)).replaceAll("\\", "/");
    return real.includes("/node_modules/@ngosangns/ns-bridge/");
  } catch {
    return false;
  }
}

export interface UpdateCheckOptions {
  /** Version baked into the running bundle. */
  running: string;
  /** Version in the bundle's manifest on disk; differs from `running` after an update. */
  installed?: string;
  /** Host name for the restart hint: "Pi", "OMP", "DSH". */
  host: string;
  /** Automatic install is allowed only for a global npm install. */
  global: boolean;
  /** Receives each notice. A background install can call this a second time. */
  notify: (notice: UpdateNotice) => void;
  /**
   * Announce an available version on every check, not once a day. A host with a
   * persistent banner (DSH) needs this: a restart must bring the banner back.
   */
  reannounce?: boolean;
  env?: NodeJS.ProcessEnv;
  paths?: UpdatePaths;
  now?: number;
  fetchLatest?: () => Promise<string | undefined>;
  install?: (version: string, logPath: string) => Promise<number>;
}

/** Notice keys already shown in this process. OMP re-fires `session_start`; the user hears each thing once. */
const shown = new Set<string>();

export function resetUpdateCheckForTests(): void {
  shown.clear();
}

/**
 * Decide and report. Every failure is swallowed: this runs beside a model
 * session and must never break it.
 */
export async function checkForUpdate(options: UpdateCheckOptions): Promise<void> {
  try {
    await run(options);
  } catch {
    // Offline, read-only home, a bad state file: the session goes on without a notice.
  }
}

async function run(options: UpdateCheckOptions): Promise<void> {
  const env = options.env ?? process.env;
  const paths = options.paths ?? updatePaths();
  const now = options.now ?? Date.now();
  const mode = resolveUpdateMode(env, paths);
  if (mode === "off") return;

  const emit = (notice: UpdateNotice): void => {
    const key = `${notice.kind}:${notice.version}`;
    if (shown.has(key)) return;
    shown.add(key);
    options.notify(notice);
  };
  const installed = options.installed ?? options.running;

  // The disk already holds a newer build than this process runs.
  if (compareVersions(installed, options.running) > 0) {
    emit(restartNotice(installed, options.host));
    return;
  }

  let state = readJsonFile<UpdateState>(paths.state) ?? {};
  let latest = state.latest;
  if (state.checkedAt === undefined || now - state.checkedAt >= UPDATE_CHECK_TTL_MS) {
    latest = (await (options.fetchLatest ?? fetchLatestVersion)()) ?? state.latest;
    // A failed lookup is also recorded, so an offline machine asks once a day, not once a session.
    state = { ...state, checkedAt: now, ...(latest ? { latest } : {}) };
    writeJsonFileAtomic(paths.state, state);
  }
  if (!latest || compareVersions(latest, installed) <= 0) return;

  const triedRecently = state.attempt?.version === latest && now - state.attempt.at < ATTEMPT_COOLDOWN_MS;
  if (mode === "auto" && options.global && !triedRecently) {
    if (!acquireLock(paths.lock, now)) return; // another host process is already installing
    writeJsonFileAtomic(paths.state, { ...state, attempt: { version: latest, at: now } });
    emit({
      kind: "installing",
      level: "info",
      version: latest,
      message: `ns-bridge ${latest} is available. Installing it in the background. Restart ${options.host} when it finishes.`,
    });
    const code = await (options.install ?? installLatest)(latest, paths.log);
    rmSync(paths.lock, { force: true });
    if (code === 0) emit(restartNotice(latest, options.host));
    else {
      emit({
        kind: "failed",
        level: "warning",
        version: latest,
        message: `The background update to ns-bridge ${latest} failed. Run "ns-bridge update". Log: ${paths.log}`,
      });
    }
    return;
  }

  if (!options.reannounce && state.announced?.version === latest && now - state.announced.at < ANNOUNCE_TTL_MS) return;
  writeJsonFileAtomic(paths.state, { ...state, announced: { version: latest, at: now } });
  emit({
    kind: "available",
    level: "info",
    version: latest,
    message: `ns-bridge ${latest} is available (installed ${installed}). Run "ns-bridge update", then restart ${options.host}.`,
  });
}

function restartNotice(version: string, host: string): UpdateNotice {
  return {
    kind: "restart",
    level: "info",
    version,
    message: `ns-bridge ${version} is installed. Restart ${host} to use it.`,
  };
}

/** Exclusive-create lock. A lock older than `LOCK_STALE_MS` is taken over. */
function acquireLock(path: string, now: number): boolean {
  try {
    mkdirSync(dirname(path), { recursive: true });
    closeSync(openSync(path, "wx"));
    return true;
  } catch {
    try {
      if (now - statSync(path).mtimeMs < LOCK_STALE_MS) return false;
      rmSync(path, { force: true });
      closeSync(openSync(path, "wx"));
      return true;
    } catch {
      return false;
    }
  }
}
