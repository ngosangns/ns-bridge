# Model checks

`task verify:tla` (or `pnpm verify:tla`) model checks the models here with
[TLA-ts](https://tla-ts.com), pinned as a development dependency. `task check`,
the pre-commit hook, runs it. It takes about two seconds.

| Model | Real code | Rule |
|---|---|---|
| `grok-lock/` | `packages/cli/src/util/file-lock.ts`, the lock around the Grok token refresh | one process holds the lock at a time, also when two find the lock of a crashed process |

## Limits

- Two processes, and a lock that starts stale. `fs.ts` stands in for the file
  system; the real calls are in `vendors/grok/auth.ts`.
- Not covered: a holder that is alive but takes longer than the 30 s stale age,
  and a second crash inside the few file calls that remove a stale lock.
- Not modelled: the retry loops of Kiro and Devin, whose limits are counters
  inside the stream functions and are covered by their tests.

## Reading a failure

`Error: Invariant <rule> is violated.` is followed by numbered states. In a
model of async code, `openRequests` lists the file calls in flight and
`CompleteRequest` finishes one of them. Read down to the first state that looks
wrong. The runner also fails when TLA-ts skips an export (`tla-ts calls no ...`),
because the states behind it were never checked.
