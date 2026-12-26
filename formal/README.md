# Model checks and the rule map

`pnpm run verify:formal` (also the end of `task check`, which the pre-commit
hook runs) model checks the `*.tla.ts` files here with [TLA-ts](https://tla-ts.com)
and runs the whole vulnerable suite with coverage floors (lines 90, branches 80,
functions 85, over `packages/cli/src/**/*.ts` minus the host-wiring/entry files
listed in `vitest.config.ts`). `pnpm test` runs tests without coverage;
`pnpm verify:tla` runs only the models.

## Map of rules (derived from the code)

| # | Kind | Rule | Real code | What checks it |
|---|---|---|---|---|
| S1 | Ordering / crash / several actors | Grok token refresh lock: one holder of `auth.lock` at a time, including when a crashed holder left a stale lock and two waiters race to clear it | `packages/cli/src/util/file-lock.ts`, `vendors/grok/auth.ts` (`acquireAuthLock`, `refreshSession`) | `formal/grok-lock/` TLA-ts (165 states; before-fault config: remove the `.steal` guard, both waiters hold), `test/vendors/grok/auth.test.ts` (real lock/token tests), `test/vendors/grok/auth-edges.test.ts` |
| S2 | Ordering / crash | Grok refresh: a silent network call ends before the waiter's 20 s wait and before the 30 s stale age; a refresh failure keeps a still-valid token; rotated refresh token refused if it could not be stored; a second process's write wins via `skipped` | `vendors/grok/auth.ts` | `test/vendors/grok/auth.test.ts`, `test/vendors/grok/auth-edges.test.ts`; the lock bound is modeled by hand (the model does not model wall-clock time) |
| S3 | Parsing / state machine | Devin protobuf wire codec: encode/decode for every scalar kind, optional/repeated/packed/maps/messages/oneof, defaults, unknown-field retention, stable re-encode, non-finite float/double, malformed wire rejection (wire type, wrong wire type, truncated varint/bytes/fixed, 32/64-bit varint overflow) | `vendors/devin/proto/protobuf.ts` | `test/vendors/devin/protobuf-properties.test.ts` (fast-check round-trip and malformed-byte properties), `test/vendors/devin/protobuf.test.ts`; `test/vendors/devin/errors-usage.test.ts` exercises real message schemas |
| S4 | Parsing / conservation | `google.protobuf.Value` JSON value codec: encode/decode JSON values (null/bool/number/string/list/struct) and skip unknown fields; reject bad wire types | `vendors/devin/proto/protobuf.ts` (`encodeJsonValue`, `decodeJsonValue`) | `test/vendors/devin/protobuf-properties.test.ts` property + explicit edge cases |
| S5 | Parsing / state machine | Grok Responses SSE parser and reducer: frames split by CRLF/LF with UTF-8 across chunks, multi-line `data:`, `[DONE]` skipped, malformed JSON error; block open/close/order, text/thinking deltas conserved into `*_end`, tool arguments/reasoning, output-item fallback, usage, stop reasons, error events, single `start`/`done` | `vendors/grok/sse.ts` | `test/vendors/grok/sse-properties.test.ts` (property: arbitrary chunk boundaries; deltas lossless; edge branches), `test/vendors/grok/sse.test.ts`, `test/vendors/grok/stream.test.ts` |
| S6 | Ordering / state machine | Devin capacity retry: retry only before any content is emitted, exponential backoff, no replay after commit | `vendors/devin/capacity-retry.ts` | `test/vendors/devin/capacity-retry.test.ts` (existing); not modeled in TLA-ts because it is one retry loop around a stream |
| S7 | Ordering / state machine | Devin chat stream: Connect frames, auth metadata (session token vs legacy key 401 retry), router assignment, tool-call assembly, thinking/text ordering, protocol/error mapping | `vendors/devin/{client,connect,stream,request-builder,errors}.ts` | `test/vendors/devin/stream.test.ts`, `connect.test.ts`, `request-builder.test.ts`, `errors.test.ts`, `errors-usage.test.ts`, `capacity-retry.test.ts` |
| S8 | Ordering / state machine | Kiro stream: history validation/repair, tokenizer estimate, event parser, thinking/tool parsers, retry budgets, 403 credential rotation, truncation | `vendors/kiro/*.ts` | `test/vendors/kiro/{stream,history,history-validator,retry,event-parser,thinking-parser,tool-use-parser,invoke-tool-parser,bracket-tool-parser,transform,truncation,tokenizer,cache-estimator,cache-from-credits,long-context,usage-tracking}.test.ts`; retry budgets are counters inside a generator, covered by tests, not modeled |
| S9 | Permission / sign-in | Kiro credential choice: `KIRO_AUTH_SOURCE` cli/ide precedence, cli+IDE store reads, API-key `ksk_` validation, rotation from store vs refresh, profile ARN carry/keep/drop rules, IDE token expiry and malformed-file rejection | `vendors/kiro/{oauth,kiro-cli,kiro-ide,credential-rotation,host-auth,management,token-type}.ts` | `test/vendors/kiro/{oauth,kiro-cli,kiro-cli-store-path,kiro-ide,credential-rotation,host-auth,management,token-type,profile}.test.ts` |
| S10 | Permission / sign-in | Grok auth: session file candidates, account pick priority, expiry skew/still-valid, custom OIDC discovery cache, refresh timeout, token writeback only when the stored refresh token still matches, never read console API key | `vendors/grok/{auth,headers}.ts` | `test/vendors/grok/{auth,auth-edges,headers}.test.ts` |
| S11 | Permission / sign-in | Devin credentials: flat TOML parser/writer (quotes, escapes, unrelated keys preserved, 0600), env vs file token resolution, API-key vs OAuth classification, JWT expiry/fallback, PKCE login callback state check and code+verifier exchange, no refresh for expired OAuth | `vendors/devin/{credentials,oauth}.ts` | `test/vendors/devin/{credentials,oauth}.test.ts` (local loopback PKCE flow; no outside service), `test/adapters/pi/devin-discover.test.ts` |
| S12 | Permission / sign-in | Qoder credential store: machine-id key, decrypt/encrypt round-trip, wrong key fails, optional fields, auth/client error classification | `vendors/qoder/{store,auth,errors,stream,usage}.ts` | `test/vendors/qoder/{store,auth,errors,stream,usage,prompt,quota,reduce}.test.ts` |
| S13 | Permission / sign-in | Arnict API key resolution and request/SSE/usage mapping | `vendors/arnict/*.ts` | `test/vendors/arnict/*.test.ts` |
| S14 | Conservation / calculation | Retry-After / `retry-after-ms` / `x-ratelimit-reset-after` parsing (numeric seconds, HTTP date relative to now, past date→0, invalid fallthrough) and exponential backoff monotonic bounded | `util/retry.ts` | `test/util/retry-properties.test.ts` (fast-check properties), `test/util/retry.test.ts` |
| S15 | Conservation / calculation | Usage accounting: stream usage normalizes to neutral counters (input+output+cache totals equal total), ledger sums cache-read over prompt tokens, credits cap, cold-step rules; Qoder usage cache split and clamp | `util/usage-ledger.ts`, `vendors/qoder/usage.ts`, `vendors/{devin,grok,kiro,arnict}/usage.ts`, `usage.ts` | `test/util/usage-ledger.test.ts`, `test/vendors/qoder/usage.test.ts`, vendor usage tests, `test/cli.test.ts` usage section |
| S16 | Calculation | Compaction policy: context window ceiling/floor, reserve/token threshold derivation, model cache writes | `util/compaction.ts`, `compaction-policy.ts`, `vendors/*/models.ts` | `test/util/compaction.test.ts`, `test/compaction-policy.test.ts`, `test/bridge/compaction-reserve.test.ts`, `test/vendors/{devin/models,kiro/models,grok/catalog,qoder/catalog}).test.ts` |
| S17 | Calculation | Token budgeting / bridge conversion: Anthropic Messages request/SSE/tool-name/effort/compaction between hosts and vendor cores | `bridge/*.ts` | `test/bridge/{anthropic-request,anthropic-server,anthropic-stream,import-budget,pi-context,pi-stream,dsh-messages,dsh-stream,tool-names,compaction-reserve}.test.ts` |
| S18 | Permission / ordering | Host/provider wiring: install/update/uninstall plans (migrate old npm plugins, link local bundles, prune), provider enable/disable selection shared file, DSH patch rows, desktop profile refused while DSH runs, OpenCode touched only if config exists | `hosts.ts`, `providers.ts`, `selection.ts`, `dsh-patch.ts`, `plugin.ts`, `zcode-config.ts`, `serve.ts` | `test/hosts.test.ts`, `test/cli.test.ts`, `test/install.test.ts`, `test/plugin.test.ts`, `test/zcode-config.test.ts`, `test/serve.test.ts`, `test/dsh-patch.test.ts` |
| S19 | Permission / ordering | OpenCode/ZCode local HTTP server: loopback-only unless `--allow-remote`, port/config handling, Anthropic route success/refusal, session/model list, 401 mapping | `serve.ts`, `bridge/anthropic/server.ts`, `adapters/local/backends.ts` | `test/serve.test.ts`, `test/bridge/anthropic-server.test.ts`, `test/backends.test.ts` |
| S20 | Permission / ordering | Pi/DSH host adapters: provider registration, login callbacks, model catalogs, key escaping, host-specific tool/name rules | `adapters/pi/**`, `adapters/dsh/**`, `adapters/omp/**`, `adapters/opencode/**` | Existing contract/adapter tests (`test/adapters/**`), plus `test/adapters/pi/register-edges.test.ts` (Grok command actions, cache branches, Devin/Kiro helpers). Host registration files listed in `vitest.config.ts` coverage excludes are wiring only; not every host callback is exercised |
| S21 | Conservation / retry | Cache and update checks: catalog TTL/corrupt-file fallback, atomic cache write, update-notice state and dedupe | `util/cache.ts`, `util/update-check.ts`, `host-update.ts`, `adapters/pi/shared/catalog-cache.ts` | `test/util/cache.test.ts`, `test/util/update-check.test.ts`, `test/adapters/pi/catalog-cache.test.ts`, `test/adapters/pi/update-notice.test.ts`, `test/adapters/pi/shared-http.test.ts` |
| S22 | Permission / safety | Error text redaction: errors never include bearer tokens/API keys; HTML error bodies suppressed; JSON error details bounded/truncated; Connect trailer evidence bounded | `vendors/devin/errors.ts`, `vendors/kiro/debug.ts`, `vendors/kiro/errors.ts`, `vendors/grok/errors.ts`, `vendors/qoder/errors.ts`, `vendors/arnict/errors.ts`, `bridge/errors.ts` | `test/vendors/devin/errors.test.ts`, `errors-usage.test.ts`, `errors`, vendor vocabulary tests; no formal proof of redaction |
| S23 | Generated schemas | Devin wire schemas (`// @generated`) contain many message/enum declarations; only the fields used by the client and the tests are exercised | `vendors/devin/proto/devin-messages.ts` | Generic codec is property-tested; individual generated fields are not exhaustively tested |
| S24 | Tool helpers | Tokenizer/parser helpers for Qoder prompt/reduce, Kiro bracket/tool/thinking parsers, Devin protobuf schema field access | vendor parser files | Vendor unit/fixture tests (see vendor folders); not property-tested beyond cases above |

## What the models do not prove

- `grok-lock` TLA-ts model: two processes, one lock path, stale lock present
  initially; `fs.ts` is a stand-in for the real file system and the `wait` step
  ignores the 20 s clock. It proves mutual exclusion under the modelled
  interleavings, not real OS timing, crashes during the few syscall steps
  inside `removeStaleLock`, or disk-full errors. The real `file-lock.ts` is the
  code under the model; `auth.test.ts` / `auth-edges.test.ts` check the real
  file-lock and token flow.
- There is **no TLA+ model** for Kiro/Devin/Grok retry loops or stream state
  machines: the retry budgets are counters inside large async generators and a
  model would restate the loop; they are covered by deterministic and
  property tests with fake fetch/streams, and fake DNS/network is never used.
- Property tests (fast-check) run on bounded inputs: protobuf messages with
  short strings/arrays/maps, small SSE chunk splits, 80-120 cases per property.
  Passing them is strong sampling evidence, not a proof over all strings or
  all real server traffic. `google.protobuf.Value` tests finite JSON numbers;
  NaN/Infinity are tested directly (not in the property).
- The coverage floor's `include` is `packages/cli/src/**/*.ts`, minus the
  entry/host-wiring files in `vitest.config.ts` (main/refresh/self/host-entry,
  OMP/OpenCode/DSH index barrels, Pi extension/provider/api-mode/message
  bindings). Those files spawn hosts or need a real host runtime; they are not
  counted as covered. Within the included set, tests use mocked host/vendor
  boundaries where appropriate; only the local loopback PKCE test opens a
  socket (127.0.0.1, closed by the test).
- Old-host behaviour (Pi/OMP/DSH/OpenCode/ZCode CLIs reading generated
  configs) is verified by contract/plan tests and dry-run tests, not by running
  each host application.
- No real vendor accounts/services are contacted in these tests; refresh,
  catalog, stream, and login tests use injected fakes. Live smoke tests under
  `test/.../live/` are skipped unless `NS_PI_LIVE=1`.
