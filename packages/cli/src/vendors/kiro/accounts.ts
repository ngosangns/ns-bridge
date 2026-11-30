// ABOUTME: Named Kiro logins. Each is a snapshot of the kiro-cli credential store rows.
// ABOUTME: `use` swaps a snapshot into the store, which every host reads on its next request.

import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { getKiroCliDbPath, getNodeSqlite } from "./kiro-cli.js";
import { writeKiroProfileSelection } from "./profile.js";

/** One JSON snapshot per account, mode 0600: it holds refresh tokens and client secrets. */
export const KIRO_ACCOUNTS_DIR = join(homedir(), ".ns-bridge", "kiro-accounts");
/** Which snapshot the kiro-cli store was last switched to or saved as. */
export const KIRO_ACTIVE_ACCOUNT_PATH = join(homedir(), ".ns-bridge", "kiro-account.json");

/** kiro-cli state rows that belong to a login: the pinned profile and the IdC sign-in target. */
const STATE_KEYS = ["api.codewhisperer.profile", "auth.idc.start-url", "auth.idc.region"] as const;

const ACCOUNT_NAME = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,63}$/;

export interface KiroAccountPaths {
  /** The kiro-cli store, or undefined when kiro-cli never ran here. */
  dbPath: string | undefined;
  dir: string;
  activePath: string;
}

export function defaultKiroAccountPaths(): KiroAccountPaths {
  return { dbPath: getKiroCliDbPath(), dir: KIRO_ACCOUNTS_DIR, activePath: KIRO_ACTIVE_ACCOUNT_PATH };
}

interface KiroCliLogin {
  auth: Record<string, string>;
  state: Record<string, string>;
}

interface KiroAccountSnapshot extends KiroCliLogin {
  version: 1;
  name: string;
  savedAt: string;
}

export interface KiroAccountSummary {
  name: string;
  savedAt: string;
  authMethod: "idc" | "desktop" | "external-idp" | "unknown";
  region?: string;
  startUrl?: string;
  profileArn?: string;
  active: boolean;
}

export function isValidKiroAccountName(name: string): boolean {
  return ACCOUNT_NAME.test(name);
}

function requireName(name: string): void {
  if (!isValidKiroAccountName(name)) {
    throw new Error(
      `invalid account name ${JSON.stringify(name)}: use letters, digits, and . _ @ - (start with a letter or digit)`,
    );
  }
}

function requireStore(paths: KiroAccountPaths): string {
  if (!paths.dbPath) throw new Error("no kiro-cli store found; run `kiro-cli login` first");
  return paths.dbPath;
}

function openDb(dbPath: string, readOnly: boolean) {
  const sqlite = getNodeSqlite();
  if (!sqlite) throw new Error("kiro account needs Node's built-in node:sqlite (Node 22.13 or newer)");
  return new sqlite.DatabaseSync(dbPath, { readOnly });
}

function hasToken(login: KiroCliLogin): boolean {
  return Object.keys(login.auth).some((key) => key.endsWith(":token"));
}

function readLogin(dbPath: string): KiroCliLogin {
  const db = openDb(dbPath, true);
  try {
    const login: KiroCliLogin = { auth: {}, state: {} };
    for (const row of db.prepare("SELECT key, value FROM auth_kv").all()) {
      if (typeof row.key === "string" && typeof row.value === "string") login.auth[row.key] = row.value;
    }
    const stateQuery = db.prepare("SELECT value FROM state WHERE key = ?");
    for (const key of STATE_KEYS) {
      const value = stateQuery.get(key)?.value;
      if (typeof value === "string") login.state[key] = value;
    }
    return login;
  } finally {
    db.close();
  }
}

/** Replace the store's login rows with the snapshot's, atomically. Other state rows stay. */
function writeLogin(dbPath: string, login: KiroCliLogin): void {
  const db = openDb(dbPath, false);
  try {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec("DELETE FROM auth_kv");
      const insertAuth = db.prepare("INSERT INTO auth_kv (key, value) VALUES (?, ?)");
      for (const [key, value] of Object.entries(login.auth)) insertAuth.run(key, value);
      const deleteState = db.prepare("DELETE FROM state WHERE key = ?");
      const insertState = db.prepare("INSERT INTO state (key, value) VALUES (?, ?)");
      for (const key of STATE_KEYS) {
        deleteState.run(key);
        const value = login.state[key];
        if (value !== undefined) insertState.run(key, value);
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } finally {
    db.close();
  }
}

function snapshotPath(paths: KiroAccountPaths, name: string): string {
  return join(paths.dir, `${name}.json`);
}

function writePrivate(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporaryPath, content, { encoding: "utf-8", mode: 0o600 });
    renameSync(temporaryPath, path);
    chmodSync(path, 0o600);
  } finally {
    rmSync(temporaryPath, { force: true });
  }
}

function writeSnapshot(paths: KiroAccountPaths, name: string, login: KiroCliLogin): KiroAccountSnapshot {
  const snapshot: KiroAccountSnapshot = { version: 1, name, savedAt: new Date().toISOString(), ...login };
  writePrivate(snapshotPath(paths, name), `${JSON.stringify(snapshot, null, 2)}\n`);
  return snapshot;
}

function readSnapshot(paths: KiroAccountPaths, name: string): KiroAccountSnapshot | undefined {
  try {
    const value = JSON.parse(readFileSync(snapshotPath(paths, name), "utf-8")) as Partial<KiroAccountSnapshot>;
    if (value.version !== 1 || typeof value.auth !== "object" || value.auth === null) return undefined;
    return { version: 1, name, savedAt: String(value.savedAt ?? ""), auth: value.auth, state: value.state ?? {} };
  } catch {
    return undefined;
  }
}

export function readActiveKiroAccount(paths: KiroAccountPaths = defaultKiroAccountPaths()): string | undefined {
  try {
    const { name } = parseJson(readFileSync(paths.activePath, "utf-8"));
    return typeof name === "string" && isValidKiroAccountName(name) ? name : undefined;
  } catch {
    return undefined;
  }
}

function writeActive(paths: KiroAccountPaths, name: string | undefined): void {
  if (!name) {
    rmSync(paths.activePath, { force: true });
    return;
  }
  mkdirSync(dirname(paths.activePath), { recursive: true });
  writeFileSync(paths.activePath, `${JSON.stringify({ name }, null, 2)}\n`, "utf-8");
}

function parseJson(text: string | undefined): Record<string, unknown> {
  try {
    const value = text ? (JSON.parse(text) as unknown) : undefined;
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function summarize(snapshot: KiroAccountSnapshot, active: boolean): KiroAccountSummary {
  const tokenKeys: Array<[string, KiroAccountSummary["authMethod"]]> = [
    ["kirocli:odic:token", "idc"],
    ["codewhisperer:odic:token", "idc"],
    ["kirocli:social:token", "desktop"],
    ["kirocli:external-idp:token", "external-idp"],
  ];
  const found = tokenKeys.find(([key]) => snapshot.auth[key] !== undefined);
  const token = parseJson(found ? snapshot.auth[found[0]] : undefined);
  const profile = parseJson(snapshot.state["api.codewhisperer.profile"]);
  const text = (value: unknown): string | undefined => (typeof value === "string" && value ? value : undefined);
  const region = text(token.region);
  const startUrl = text(token.start_url);
  const profileArn = text(profile.arn) ?? text(token.profile_arn);
  return {
    name: snapshot.name,
    savedAt: snapshot.savedAt,
    authMethod: found?.[1] ?? "unknown",
    ...(region ? { region } : {}),
    ...(startUrl ? { startUrl } : {}),
    ...(profileArn ? { profileArn } : {}),
    active,
  };
}

export function listKiroAccounts(paths: KiroAccountPaths = defaultKiroAccountPaths()): KiroAccountSummary[] {
  if (!existsSync(paths.dir)) return [];
  const active = readActiveKiroAccount(paths);
  const accounts: KiroAccountSummary[] = [];
  for (const file of readdirSync(paths.dir).sort()) {
    if (!file.endsWith(".json")) continue;
    const name = file.slice(0, -".json".length);
    if (!isValidKiroAccountName(name)) continue;
    const snapshot = readSnapshot(paths, name);
    if (snapshot) accounts.push(summarize(snapshot, name === active));
  }
  return accounts;
}

/** Save the login kiro-cli holds now as `name`, and mark it active. */
export function saveKiroAccount(
  name: string,
  options: { overwrite: boolean },
  paths: KiroAccountPaths = defaultKiroAccountPaths(),
): KiroAccountSummary {
  requireName(name);
  const login = readLogin(requireStore(paths));
  if (!hasToken(login)) throw new Error("kiro-cli holds no login; run `kiro-cli login` first");
  if (!options.overwrite && readSnapshot(paths, name)) {
    throw new Error(`account ${name} already exists; pass --force to replace it with the current login`);
  }
  const snapshot = writeSnapshot(paths, name, login);
  writeActive(paths, name);
  return summarize(snapshot, true);
}

export interface KiroAccountSwitch {
  account: KiroAccountSummary;
  /** The account the outgoing login was saved back into, when there was one. */
  savedAs?: string;
}

/**
 * Put `name`'s login into the kiro-cli store.
 *
 * Refresh rotates tokens in the store, so the outgoing login is first written
 * back into the snapshot that is active. A store login with no active snapshot
 * would be lost, so that case needs `force`. Profile pin is dropped because a
 * pinned ARN belongs to the account that pinned it.
 */
export function useKiroAccount(
  name: string,
  options: { force: boolean },
  paths: KiroAccountPaths = defaultKiroAccountPaths(),
): KiroAccountSwitch {
  requireName(name);
  const target = readSnapshot(paths, name);
  if (!target) throw new Error(`no Kiro account named ${name}`);
  const dbPath = requireStore(paths);
  const active = readActiveKiroAccount(paths);
  if (active === name) return { account: summarize(target, true) };

  const current = readLogin(dbPath);
  let savedAs: string | undefined;
  if (hasToken(current)) {
    if (active && readSnapshot(paths, active)) {
      writeSnapshot(paths, active, current);
      savedAs = active;
    } else if (!options.force) {
      throw new Error(
        "the current kiro-cli login is not saved as an account and would be lost; " +
          "run `ns-bridge kiro account add <name>` first, or pass --force",
      );
    }
  }
  writeLogin(dbPath, target);
  writeActive(paths, name);
  writeKiroProfileSelection(undefined);
  return { account: summarize(target, true), ...(savedAs ? { savedAs } : {}) };
}

export function removeKiroAccount(name: string, paths: KiroAccountPaths = defaultKiroAccountPaths()): void {
  requireName(name);
  if (!readSnapshot(paths, name)) throw new Error(`no Kiro account named ${name}`);
  rmSync(snapshotPath(paths, name), { force: true });
  if (readActiveKiroAccount(paths) === name) writeActive(paths, undefined);
}
