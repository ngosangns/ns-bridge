# ns-bridge

## Branching

- Work only on `main`. Do not create new branches.
- Commit directly on `main` and push to `origin/main`.
- Exception: Firstmate delivery workers may use one short-lived `fm/<task>` branch per task to open a pull request into `main`; that branch is deleted as soon as it is merged.

## Where code goes

- Everything lives in one publishable package, `packages/cli` (`@ngosangns/ns-bridge`). Its folders are layered, and imports point down only.
- Vendor wire protocol (requests, streaming, retries, credentials, model catalog, usage, token refresh, login) → `packages/cli/src/vendors/<vendor>`. Those cores run in the host process. No host types there.
- Host translation shared by every vendor (Pi-family, Harness, local server) → `packages/cli/src/bridge`.
- Plumbing no vendor owns (retry headers, backoff, atomic JSON cache, usage ledger) → `packages/cli/src/util`.
- Host adapters (`src/adapters/pi`, `src/adapters/omp`, `src/adapters/dsh/<vendor>`) stay glue: register with the host, wire core + bridge together. If two adapters need the same logic, it belongs in a core or the bridge.
- npm publishes only `@ngosangns/ns-bridge`. The old provider packages (`ns-kiro-core`, `ns-pi-provider`, and the rest) stay at their last versions and are deprecated on npm. Their code is folded into `packages/cli`; do not recreate them.
- Hosts read model catalog files. `ns-bridge models refresh` is the command that writes them.
- See DEVELOPER.md for the full layering and the release flow.
