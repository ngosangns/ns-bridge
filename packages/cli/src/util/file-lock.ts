// ABOUTME: A lock file shared between processes, with recovery after a holder that crashed.
// ABOUTME: The file system is passed in and nothing is imported, so formal/ can model check it.

export interface LockIo {
  /** Create the file only if it is absent. */
  create(path: string): Promise<boolean>;
  /** True when the file exists and is old enough to belong to a crashed process. */
  isStale(path: string): Promise<boolean>;
  remove(path: string): Promise<void>;
  /** Pause before the next try. False when the caller has waited long enough. */
  wait(): Promise<boolean>;
}

/** Take the lock. False when another process kept it for the whole wait. */
export async function acquireFileLock(io: LockIo, lockPath: string): Promise<boolean> {
  for (;;) {
    if (await io.create(lockPath)) return true;
    if ((await io.isStale(lockPath)) && (await removeStaleLock(io, lockPath))) continue;
    if (!(await io.wait())) return false;
  }
}

/**
 * Remove a stale lock, one process at a time. Without the guard, two waiters
 * can both see the old file, and the slower one removes the lock the faster one
 * has just created: both then hold it.
 */
async function removeStaleLock(io: LockIo, lockPath: string): Promise<boolean> {
  const guard = `${lockPath}.steal`;
  if (!(await io.create(guard))) {
    // A process that crashed inside this function leaves the guard behind.
    if (await io.isStale(guard)) await io.remove(guard);
    return false;
  }
  try {
    // Look again: the lock may have been replaced before the guard was ours.
    if (await io.isStale(lockPath)) await io.remove(lockPath);
    return true;
  } finally {
    await io.remove(guard);
  }
}
