# ns-bridge

Kiro, Devin, Grok, Arnict, and Qoder for [Pi](https://pi.dev), [OMP](https://github.com/can1357/oh-my-pi),
[OpenCode](https://opencode.ai), and the [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness).

The published package is [`@ngosangns/ns-bridge`](https://www.npmjs.com/package/@ngosangns/ns-bridge):

```bash
npm install -g @ngosangns/ns-bridge
ns-bridge help
```

`ns-bridge` ships the host extensions prebuilt, registers them with Pi, OMP,
DSH, and OpenCode, and writes model catalogs in its own process. The hosts read
those files.

```bash
ns-bridge install --dry-run # preview pi + omp (+ opencode if it is set up); DSH needs --profile
ns-bridge install          # pi + omp (+ opencode if it is set up); DSH needs --profile
ns-bridge update               # this CLI, from npm
ns-bridge update-check auto    # notify (default) | auto | off
ns-bridge models list
ns-bridge usage                # cache hit and tokens the plugins recorded
ns-bridge providers disable pi grok
ns-bridge models refresh
```

Mutating commands apply by default; pass `--dry-run` to preview them. DSH needs `--profile <name>`.
The `desktop` profile stays with the Electron app. See [packages/cli](packages/cli).

## Update notices

Pi, OMP, and DSH tell you when a newer `@ngosangns/ns-bridge` is on npm. Pi and OMP show a notice at session start.
DSH shows a dismissible banner. The registry is asked once a day. `ns-bridge update-check` picks what happens:

| Mode | Behaviour |
| --- | --- |
| `notify` (default) | Show the notice. Run `ns-bridge update` yourself. |
| `auto` | Run `npm install -g` in the background, log to `~/.ns-bridge/logs/update.log`, then ask for a restart. Only for a global npm install, never a checkout the hosts link to. |
| `off` | Check nothing. `NS_BRIDGE_UPDATE_CHECK`, `CI`, and `PI_OFFLINE` also turn it off. |

The host keeps the old version in memory until you restart it. Existing DSH profiles need one `ns-bridge install dsh`
to get the banner plugin (`ns-dsh-update`).

## Sign in

Each host reads the session the vendor's own CLI leaves on the machine,
refreshes it, and writes the refresh back so that CLI stays on the same token.

```bash
kiro-cli login        # Builder ID, IAM Identity Center, Google, GitHub, enterprise OIDC
devin auth login      # or: /login devin inside Pi
grok login            # Grok runs through the local grok CLI (or XAI_API_KEY)
qodercli login        # or: QODER_PERSONAL_ACCESS_TOKEN
```

A Kiro API key (`ksk_…`) and `KIRO_API_KEY` are accepted directly.

## Arnict

Arnict is an OpenAI-compatible API at `https://api.arnict.com/v1` for open
models, signed in with an API key rather than a vendor CLI:

```bash
ns-bridge arnict login   # reads the key from piped stdin or a hidden prompt,
                         # stores it in ~/.ns-bridge/arnict.json (0600)
ns-bridge arnict status
ns-bridge models refresh arnict
```

`ARNICT_API_KEY` outranks the file. Every host gets `arnict` from the
extensions `ns-bridge install` registers; a provider without a key registers
nothing. `ns-bridge zcode setup` adds `arnict` on its own when the vendor is
enabled and a key is present.

Models (USD per 1M tokens, input/cached/output, arnict.com/docs/pricing):
`zai/glm-5.3-flash-uncensored` at 0.125/0.05/0.50 and
`zai/glm-5.3-uncensored` at 1.25/0.30/2.25.

## Qoder

Qoder talks straight to Qoder's model server (OpenAI-style SSE) from the host
process — no qodercli daemon, no SDK worker runtime. The bearer token comes
from `qodercli login` (the credential store is decrypted locally with a
vendored wasm) or `QODER_PERSONAL_ACCESS_TOKEN`.

```bash
ns-bridge models refresh qoder
```

The refresh writes `~/.pi/agent/cache/ns-pi-provider/qoder.models.json` from
the model server's `models.list`, the same signed call qodercli makes (display
names, image input, reasoning efforts and each model's input ceiling). It prints
`source=live` only for that answer. If the server is unreachable or the login
expired, it prints the reason, shows the model cache qodercli keeps at
`~/.qoder/.models/` or the bootstrap list, and leaves the existing
`qoder.models.json` untouched. The catalog window is the greatest of
`max_input_tokens` and every `context_config` tier. A missing or zero bound is
ignored. Hosts compact against this window. A body the server rejects as `PAYLOAD_TOO_LARGE`
is reported as a context overflow so the host can compact and retry. Pi shows the
effort ladder as `thinkingLevelMap`; OMP shows it as per-model effort levels and
compacts on the catalog's threshold.

## Pi

```bash
ns-bridge install pi
pi --model kiro/claude-sonnet-4-6
```

Registers `kiro`, `devin`, `grok`, `arnict`, and `qoder`. `/ns-pi refresh`,
`/grok refresh`, and `/qoder status` point at `ns-bridge models refresh`.

## OMP

```bash
ns-bridge install omp
```

Registers `kiro`, `arnict`, and `qoder`. OMP ships `devin`, `xai`, and
`xai-oauth` itself, so ns-bridge does not provide `devin` or `grok` there:
sign in with `/login devin` and `/login xai-oauth` (or `DEVIN_API_KEY` /
`XAI_API_KEY`). Moving from an older install: `ns-bridge install omp` removes
the separate `ns-omp-provider-kiro` plugin. Model ids `devin/…` and `grok/…`
in OMP's `config.yml` resolve to OMP's own `devin` and (for Grok)
`xai-oauth/…` or `xai/…`.

## DeepSeek Harness

```bash
ns-bridge install dsh --profile <profile>
```

The CLI refuses profile `desktop`; the Electron app owns it. The install links
the five provider bundles and the update banner (`ns-dsh-update`) and writes their blocks into that
profile's `cordis.patch.yml`:

```yaml
- insert:
    - id: llm-kiro
      name: 'ns-dsh-llm-kiro'
      config:
        provider: kiro
    - id: llm-devin
      name: 'ns-dsh-llm-devin'
      config:
        provider: devin
    - id: llm-grok
      name: 'ns-dsh-llm-grok'
      config:
        provider: grok
    - id: llm-arnict
      name: 'ns-dsh-llm-arnict'
      config:
        provider: arnict
    - id: llm-qoder
      name: 'ns-dsh-llm-qoder'
      config:
        provider: qoder
    - id: ns-bridge-update
      name: 'ns-dsh-update'

- id: agent-default-model
  config:
    provider: kiro
    model: claude-sonnet-4-6
```

## OpenCode

```bash
ns-bridge install opencode
opencode service restart
opencode models | grep '^kiro/'
opencode run -m kiro/claude-sonnet-4-6#high "hi"
```

For OpenCode V2 only (tested on 2.3.0). `install opencode` links the prebuilt plugin into
`<config dir>/plugins/ns-bridge`, where the config dir is `OPENCODE_CONFIG_DIR`, else
`~/.config/opencode`. It edits no config file. A plain `ns-bridge install` adds OpenCode only when
that directory already exists. The link must stay valid: moving or removing the CLI breaks it until
you run `install opencode` again. `uninstall opencode` removes the link and nothing else.

The plugin registers `kiro`, `devin`, `grok`, `arnict`, and `qoder` for the vendors that have a
catalog (`ns-bridge models refresh` writes them). Each provider talks to a loopback server that runs
inside the OpenCode server process on a random port, with a random token kept in memory. Nothing
runs in the background after OpenCode exits. Reasoning effort is a variant:
`provider/model#low|medium|high|xhigh|max` (Grok has no `max`). Model windows follow ns-bridge's
per-model policy, so OpenCode compacts where the other hosts do.

`ns-bridge providers disable opencode grok` switches a vendor off. The plugin re-reads its catalogs
and `~/.ns-bridge/providers.json` every 30 seconds. A provider id that `opencode.json` also defines,
such as `kiro`, is reported at install time.

Usage records carry `host=opencode`. OpenCode shows no update notice; run `ns-bridge update-check`.

## ZCode

ZCode runs `kiro`, `devin`, and `grok` through a local Anthropic-Messages
server. `ns-bridge serve` is that server, and `ns-bridge zcode` registers its
endpoints (`/<vendor>/v1/messages`, `/<vendor>/v1/models`) as personal
providers in the ZCode app, so its model picker lists them like any other
provider.

```bash
ns-bridge serve                    # http://127.0.0.1:47821/<vendor>/v1/messages
ns-bridge zcode setup              # register the providers + install the launch agent
ns-bridge zcode status
ns-bridge zcode remove             # strips them again; ~/.ns-bridge/zcode.json stays
```

`serve` binds loopback only and reads its port and token from
`~/.ns-bridge/zcode.json`, created on first run (`NS_BRIDGE_ZCODE_CONFIG` moves
the file, `NS_BRIDGE_SERVE_TOKEN` overrides the token). A non-loopback
`--host` needs `--allow-remote`.

`setup` merges the providers into ZCode's personal provider config
(`~/.zcode/v2/provider_config.json`; `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE`
moves it) from the model catalogs. Only `ns-bridge-*` entries are touched —
other providers pass through — and every write is backed up as
`provider_config.json.bak-ns-bridge-<timestamp>`. Vendors switched off in
`~/.ns-bridge/providers.json` are not registered; `--vendors kiro,devin`
narrows further. `--default <vendor>/<model>` also makes that model ZCode's
default, at reasoning level `high`. Compaction windows follow ns-bridge's
per-model policy, so ZCode compacts where the other hosts do.

**Quit ZCode before `zcode setup` or `zcode remove`** — the app keeps the
provider config in memory and rewrites it on its next save — and restart ZCode
afterwards. `--force` skips that check. On macOS, setup also
installs a launch agent (`dev.ngosangns.ns-bridge.serve`) that keeps `serve`
running; it pins the `ns-bridge` on `PATH`, so install this CLI globally
first, and logs land in `~/.ns-bridge/logs/serve.log`. `--no-service` skips
the agent.

Running ZCode's headless CLI outside the app
(`/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs -p …`) also needs
`ZCODE_BUILTIN_PROVIDER_CONFIG_FILE=/Applications/ZCode.app/Contents/Resources/config/provider/zcode-builtin.json`.

Example flow:

```bash
npm install -g @ngosangns/ns-bridge
ns-bridge models refresh
# quit ZCode, then:
ns-bridge zcode setup --default kiro/claude-sonnet-4-6
# restart ZCode and pick an ns-bridge model
```

## Development

```bash
git clone git@github.com:ngosangns/ns-bridge.git
cd ns-bridge && pnpm install && pnpm -r build && pnpm test
```

See [DEVELOPER.md](DEVELOPER.md) for the workspace layout, testing, and how a
release is cut.

## What this is not

Kiro's and Devin's runtime APIs are reverse-engineered and have no public
specification. The vendors can change them without notice, and using them from
a client that is not their own sits outside the supported path — check your own
agreement before relying on it.

## Credit

See [NOTICE](NOTICE). The Kiro protocol is a port of
[pi-provider-kiro](https://github.com/mikeyobrien/pi-provider-kiro) by Mike
O'Brien (MIT); the Devin protocol is ported from
[oh-my-pi](https://github.com/can1357/oh-my-pi)'s built-in Devin provider (MIT).
