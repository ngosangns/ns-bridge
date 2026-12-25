import { describe, expect, it } from "vitest";
import { acquireFileLock, type LockIo } from "../../src/util/file-lock.js";

describe("acquireFileLock", () => {
  it("lets only one of two waiters take a stale lock", async () => {
    const files = new Map<string, "fresh" | "stale">([["auth.lock", "stale"]]);
    let slowStat = true;
    let resume = () => {};
    const io: LockIo = {
      async create(path) {
        if (files.has(path)) return false;
        files.set(path, "fresh");
        return true;
      },
      async isStale(path) {
        const stale = files.get(path) === "stale";
        // The first look of the first waiter returns only after the other one has the lock.
        if (slowStat) {
          slowStat = false;
          await new Promise<void>((resolve) => {
            resume = resolve;
          });
        }
        return stale;
      },
      remove: async (path) => void files.delete(path),
      wait: async () => false,
    };
    const slow = acquireFileLock(io, "auth.lock");
    await expect(acquireFileLock(io, "auth.lock")).resolves.toBe(true);
    resume();
    await expect(slow).resolves.toBe(false);
    expect(files.get("auth.lock")).toBe("fresh");
    expect(files.has("auth.lock.steal")).toBe(false);
  });

  it("clears a guard left by a process that crashed while removing a lock", async () => {
    const files = new Map<string, "fresh" | "stale">([
      ["auth.lock", "stale"],
      ["auth.lock.steal", "stale"],
    ]);
    const io: LockIo = {
      async create(path) {
        if (files.has(path)) return false;
        files.set(path, "fresh");
        return true;
      },
      isStale: async (path) => files.get(path) === "stale",
      remove: async (path) => void files.delete(path),
      wait: async () => true,
    };
    await expect(acquireFileLock(io, "auth.lock")).resolves.toBe(true);
  });
});
