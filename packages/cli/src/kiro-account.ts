/**
 * `ns-bridge kiro account` — keep several kiro-cli logins under names and swap between them.
 *
 * Each account is a snapshot of the kiro-cli credential store in
 * `~/.ns-bridge/kiro-accounts/<name>.json` (mode 0600). `use` writes the
 * snapshot back into the store, so every host follows on its next request.
 * The operations come from the refresh bundle, which keeps this module free
 * of the core.
 */

export interface KiroAccountRow {
  name: string;
  savedAt: string;
  authMethod: string;
  region?: string;
  startUrl?: string;
  profileArn?: string;
  active: boolean;
}

export interface KiroAccountOps {
  list: () => KiroAccountRow[];
  /** Save the login kiro-cli holds now under `name`. */
  save: (name: string, options: { overwrite: boolean }) => KiroAccountRow;
  /** Swap `name` into the kiro-cli store. `savedAs` names the snapshot the outgoing login went back into. */
  use: (name: string, options: { force: boolean }) => { account: KiroAccountRow; savedAs?: string };
  remove: (name: string) => void;
  /** Where the snapshots live. */
  dir: string;
}

/** The refresh bundle, loaded only when an account command runs. See {@link defaultModelRefresh}. */
export async function defaultKiroAccounts(): Promise<KiroAccountOps> {
  const specifier = "./refresh-entry.js";
  const loaded = (await import(specifier)) as { createBundledKiroAccounts: () => KiroAccountOps };
  return loaded.createBundledKiroAccounts();
}

export function formatKiroAccounts(accounts: readonly KiroAccountRow[], dir: string): string[] {
  if (accounts.length === 0) {
    return [
      `no Kiro accounts saved in ${dir}`,
      "# sign in with kiro-cli login, then run: ns-bridge kiro account add <name>",
    ];
  }
  const nameWidth = Math.max(4, ...accounts.map((account) => account.name.length));
  const methodWidth = Math.max(6, ...accounts.map((account) => account.authMethod.length));
  const regionWidth = Math.max(6, ...accounts.map((account) => (account.region ?? "—").length));
  return accounts.map((account) => {
    const mark = account.active ? "*" : " ";
    const where = account.startUrl ?? account.profileArn ?? "";
    return `${mark} ${account.name.padEnd(nameWidth)}  ${account.authMethod.padEnd(methodWidth)}  ${(account.region ?? "—").padEnd(regionWidth)}  ${where}`.trimEnd();
  });
}
