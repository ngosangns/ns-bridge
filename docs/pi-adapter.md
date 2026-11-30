# Pi adapter (`packages/cli/src/adapters/pi`)

Unified [Pi](https://pi.dev) coding-agent providers for **Kiro**, **Devin**, **Grok**, **Arnict**, and **Qoder**.

- Provider ids: `kiro`, `devin`, `grok`, `arnict`, `qoder`
- Auth: the vendor CLI's session (kiro-cli / Kiro IDE, `devin auth`, `grok`), plus API keys
- Streaming + reasoning/thinking where supported
- Model catalogs are files on disk. `ns-bridge models refresh` writes them. This package reads them.
- Commands: `/ns-pi status`, `/ns-pi refresh` (points at the CLI), `/grok status|models|refresh`, `/devin-status`

## Install in Pi

```bash
# registers the prebuilt dist/hosts/pi bundle with Pi
ns-bridge install pi

# local build (a clone of ns-bridge, after `pnpm install && pnpm -r build`)
pi install /path/to/ns-bridge/packages/cli/dist/hosts/pi

# one-shot
pi --no-extensions -e /path/to/ns-bridge/packages/cli/dist/hosts/pi
```

Then `/login kiro` (picks up the `kiro-cli login` / Kiro IDE session, or takes a
`ksk_` API key) or `/login devin` (browser PKCE, same as `devin auth login`) as
needed — an existing CLI session is used without any `/login`. Grok uses the local `grok` CLI / `~/.grok` auth (or `XAI_API_KEY`).

## Architecture

This is the Pi host adapter of [ns-bridge](https://github.com/ngosangns/ns-bridge).
Every provider is a thin registration over a shared vendor core; the
Pi-specific translation (context in, `AssistantMessageEventStream` out) is
`bridge/pi`, the same bridge the bundled OMP adapter uses.

| Provider | Protocol + auth | Model list | Stream |
|----------|-----------------|------------|--------|
| **kiro** | [Kiro core](kiro-core.md): kiro-cli / Kiro IDE session, `KIRO_API_KEY` | `~/.ns-kiro-provider-models-cache.json` | AWS event-stream, via `bridge/pi` |
| **devin** | [Devin core](devin-core.md): `/login devin` (PKCE), `credentials.toml`, env | `ns-devin-provider/models.json` under `$XDG_DATA_HOME` or `~/.local/share` | Connect/protobuf with capacity retry, via `bridge/pi` |
| **grok** | Grok core (`vendors/grok`): Grok CLI login in `~/.grok/auth.json` | `~/.pi/agent/cache/ns-pi-provider/grok.models.json` | Responses API over SSE, via `bridge/pi`. The host runs the tools |

Grok does not spawn the CLI to answer. `grok models` runs only when
`ns-bridge models refresh grok` rewrites the catalog file.

Shared modules under `adapters/pi/shared/` provide HTTP helpers, credential env resolution, and `CatalogCache` (TTL + optional ETag, in-memory + `~/.pi/agent/cache/ns-pi-provider`).

Each provider has one entry file (`kiro.ts`, `devin.ts`, `grok.ts`, `arnict.ts`,
`qoder.ts`) that re-exports its `register*Provider` and `refresh*Models`. The CLI's
refresh bundle and the OMP adapter import those entries.

## Development

From the ns-bridge root:

```bash
pnpm install && pnpm -r build
pnpm vitest run --project pi            # hermetic tests
pnpm -r check
NS_PI_LIVE=1 pnpm vitest run --project pi   # live smoke when creds present
pi --no-extensions -e ./packages/cli/dist/hosts/pi --list-models
```

## Attribution

See [NOTICE](../packages/cli/NOTICE) for upstream MIT projects this adapter adapts (pi-kiro-provider, pi-kiro-api, pi-devin-provider, pi-grok-sdk, and Pi docs/examples).

## License

MIT
