import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  type KiroAccountPaths,
  listKiroAccounts,
  readActiveKiroAccount,
  removeKiroAccount,
  saveKiroAccount,
  useKiroAccount,
} from "../../../src/vendors/kiro/accounts.js";

let tempDir: string | undefined;
afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  tempDir = undefined;
});

const TOKEN_KEY = "kirocli:odic:token";
const DEVICE_KEY = "kirocli:odic:device-registration";
const PROFILE_KEY = "api.codewhisperer.profile";

interface TestStore {
  paths: KiroAccountPaths;
  dbPath: string;
}

function setup(): TestStore {
  tempDir = mkdtempSync(join(tmpdir(), "kiro-accounts-"));
  const dbPath = join(tempDir, "data.sqlite3");
  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE auth_kv (key TEXT PRIMARY KEY, value TEXT)");
  db.exec("CREATE TABLE state (key TEXT PRIMARY KEY, value BLOB)");
  db.prepare("INSERT INTO state (key, value) VALUES (?, ?)").run("telemetryUserId", "keep-me");
  db.close();
  return { dbPath, paths: { dbPath, dir: join(tempDir, "accounts"), activePath: join(tempDir, "active.json") } };
}

/** What `kiro-cli login` leaves in the store for one user. */
function login(store: TestStore, user: string, options: { profile?: boolean } = {}): void {
  const db = new DatabaseSync(store.dbPath);
  db.exec("DELETE FROM auth_kv");
  db.exec(`DELETE FROM state WHERE key = '${PROFILE_KEY}'`);
  const token = { access_token: `${user}-access`, refresh_token: `${user}-refresh`, region: "us-east-1" };
  db.prepare("INSERT INTO auth_kv (key, value) VALUES (?, ?)").run(TOKEN_KEY, JSON.stringify(token));
  db.prepare("INSERT INTO auth_kv (key, value) VALUES (?, ?)").run(DEVICE_KEY, JSON.stringify({ client_id: user }));
  if (options.profile !== false) {
    const arn = `arn:aws:codewhisperer:us-east-1:123456789012:profile/${user}`;
    db.prepare("INSERT INTO state (key, value) VALUES (?, ?)").run(PROFILE_KEY, JSON.stringify({ arn }));
  }
  db.close();
}

function storeAccessToken(store: TestStore): string {
  const db = new DatabaseSync(store.dbPath, { readOnly: true });
  try {
    const row = db.prepare("SELECT value FROM auth_kv WHERE key = ?").get(TOKEN_KEY);
    const token: { access_token: string } = JSON.parse(String(row?.value));
    return token.access_token;
  } finally {
    db.close();
  }
}

/** The host refreshed the token inside the store. */
function rotateStoreAccessToken(store: TestStore, access: string): void {
  const db = new DatabaseSync(store.dbPath);
  const row = db.prepare("SELECT value FROM auth_kv WHERE key = ?").get(TOKEN_KEY);
  const token: object = JSON.parse(String(row?.value));
  db.prepare("UPDATE auth_kv SET value = ? WHERE key = ?").run(
    JSON.stringify({ ...token, access_token: access }),
    TOKEN_KEY,
  );
  db.close();
}

function stateKeys(store: TestStore): string[] {
  const db = new DatabaseSync(store.dbPath, { readOnly: true });
  try {
    return db
      .prepare("SELECT key FROM state ORDER BY key")
      .all()
      .map((row) => String(row.key));
  } finally {
    db.close();
  }
}

describe("kiro accounts", () => {
  it("saves the current login privately and marks it active", () => {
    const { paths } = setup();
    const store = { paths, dbPath: paths.dbPath ?? "" };
    login(store, "alice");

    const saved = saveKiroAccount("alice", { overwrite: false }, paths);

    expect(saved).toMatchObject({ name: "alice", authMethod: "idc", region: "us-east-1", active: true });
    expect(statSync(join(paths.dir, "alice.json")).mode & 0o777).toBe(0o600);
    expect(readActiveKiroAccount(paths)).toBe("alice");
    expect(listKiroAccounts(paths).map((account) => account.name)).toEqual(["alice"]);
  });

  it("refuses to save an empty store, and to replace an account without overwrite", () => {
    const store = setup();
    expect(() => saveKiroAccount("alice", { overwrite: false }, store.paths)).toThrow(/no login/);
    login(store, "alice");
    saveKiroAccount("alice", { overwrite: false }, store.paths);
    expect(() => saveKiroAccount("alice", { overwrite: false }, store.paths)).toThrow(/already exists/);
    saveKiroAccount("alice", { overwrite: true }, store.paths);
  });

  it("rejects names that would escape the accounts directory", () => {
    const store = setup();
    login(store, "alice");
    for (const name of ["../evil", "a/b", ".hidden", ""]) {
      expect(() => saveKiroAccount(name, { overwrite: false }, store.paths)).toThrow(/invalid account name/);
    }
  });

  it("swaps logins and keeps the tokens the outgoing login rotated", () => {
    const store = setup();
    login(store, "alice");
    saveKiroAccount("alice", { overwrite: false }, store.paths);
    login(store, "sang.ngo");
    saveKiroAccount("sang.ngo", { overwrite: false }, store.paths);
    rotateStoreAccessToken(store, "sang.ngo-rotated");

    const switched = useKiroAccount("alice", { force: false }, store.paths);

    expect(switched.savedAs).toBe("sang.ngo");
    expect(storeAccessToken(store)).toBe("alice-access");
    expect(readActiveKiroAccount(store.paths)).toBe("alice");

    useKiroAccount("sang.ngo", { force: false }, store.paths);
    expect(storeAccessToken(store)).toBe("sang.ngo-rotated");
  });

  it("swaps the pinned profile row and leaves unrelated state alone", () => {
    const store = setup();
    login(store, "alice");
    saveKiroAccount("alice", { overwrite: false }, store.paths);
    login(store, "bob", { profile: false });
    saveKiroAccount("bob", { overwrite: false }, store.paths);

    useKiroAccount("alice", { force: false }, store.paths);
    expect(stateKeys(store)).toEqual([PROFILE_KEY, "telemetryUserId"]);

    useKiroAccount("bob", { force: false }, store.paths);
    expect(stateKeys(store)).toEqual(["telemetryUserId"]);
  });

  it("refuses to overwrite a login that no saved account holds, unless forced", () => {
    const store = setup();
    login(store, "alice");
    saveKiroAccount("alice", { overwrite: false }, store.paths);
    login(store, "bob");
    rmSync(store.paths.activePath);

    expect(() => useKiroAccount("alice", { force: false }, store.paths)).toThrow(/would be lost/);
    expect(storeAccessToken(store)).toBe("bob-access");

    useKiroAccount("alice", { force: true }, store.paths);
    expect(storeAccessToken(store)).toBe("alice-access");
  });

  it("clears the active marker when the active account is removed", () => {
    const store = setup();
    login(store, "alice");
    saveKiroAccount("alice", { overwrite: false }, store.paths);
    removeKiroAccount("alice", store.paths);

    expect(readActiveKiroAccount(store.paths)).toBeUndefined();
    expect(listKiroAccounts(store.paths)).toEqual([]);
    expect(() => removeKiroAccount("alice", store.paths)).toThrow(/no Kiro account/);
  });
});
