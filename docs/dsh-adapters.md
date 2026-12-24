# DeepSeek Harness adapters

Kiro (AWS CodeWhisperer/Q) as a provider route in the
[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness).

Kiro speaks its own streaming protocol — AWS event-stream framing over
`generateAssistantResponse` — which no configurable route can describe, so this
registers a real `LlmAdapter` rather than a profile on a generic one.

Works with dsh 0.2 (tool results as `tool`-role messages, `developer`
tool-change messages, offloaded images) and still reads the dsh 0.1
`tool-result` blocks.

## Install

```bash
kiro-cli login
ns-bridge install dsh --profile <profile>   # omit --profile for every profile
```

That links the prebuilt bundles from the CLI package into the profile with
`dsh plugin --profile <profile> add link:<path>`. For the app-owned `desktop`
profile it edits `package.json` and runs `pnpm` instead; quit the app first.

### From a local build

To point the profile at a clone of this repo:

```bash
kiro-cli login
pnpm install && pnpm -r build
dsh plugin --profile <profile> add link:$PWD/packages/cli/dist/hosts/dsh/kiro
```

`link:` points the profile at the local build from `pnpm -r build`. The bundle
is the same one `ns-bridge install dsh` links.

Add the row to that profile's `cordis.patch.yml`:

```yaml
- insert:
    - id: llm-kiro
      name: 'ns-dsh-llm-kiro'
      config:
        provider: kiro

- id: agent-default-model
  config:
    provider: kiro
    model: claude-sonnet-4-6
```

Verify the composition, then run:

```bash
dsh --profile <profile> --dump-config | grep -A3 llm-kiro
dsh --profile <profile> "what changed in this repo?"
```

## Configuration

| Key | Default | Meaning |
| --- | --- | --- |
| `provider` | `kiro` | Provider route the adapter registers under |
| `displayName` | `Kiro` | Name shown in model selectors |
| `region` | derived | Kiro API region; derived from the credential when absent |

## Notes

- Sessions come from the machine. The adapter reads the kiro-cli store or the
  Kiro IDE token file, refreshes on expiry, and writes the refresh back. It runs
  no browser flow of its own.
- Images are sent when the deployment mounts the `attachments` service, and
  dropped otherwise — the plugin does not require that service, so a text-only
  profile still boots.
- Kiro's failure vocabulary is mapped onto the Harness routing codes
  (`AUTH`, `RATE_LIMIT`, `SERVER`, `QUOTA`, `CONTEXT_WINDOW_EXCEEDED`,
  `TIMEOUT`), so the loop's retry policy sees a classified failure rather than
  provider prose.
- A degenerate response is retried inside the adapter only while nothing has
  been delivered: the Harness assembler cannot un-deliver a block, so a response
  already streamed out is settled rather than replayed.
- Cache hit in the harness is an estimate. Kiro caches a repeated prefix
  server-side and reports no cache token counts, and the harness draws
  "Cache hit 0%" when those counts are missing. The adapter reclassifies the
  repeated prefix of one session as a cache read. The first call in a process
  has nothing to compare, and a gap longer than five minutes starts over.

Part of [ns-bridge](https://github.com/ngosangns/ns-bridge).

## Devin

DeepSeek Harness (dsh) LLM adapter that adds Devin (Cognition Cascade) as a
model provider. Sessions come from the machine — `devin auth login` — so no
credential setup lives here.

```yaml
- id: llm-devin
  name: 'ns-dsh-llm-devin'
  config:
    provider: devin
```

Streams text, reasoning, and tool calls through the Devin core and maps
Devin's failures onto the Harness `LlmError` routing codes. Works with dsh
0.2 (tool-role messages) and still reads the dsh 0.1 `tool-result` blocks —
that projection is `src/bridge/dsh`, shared with the Kiro adapter.

## Grok

DeepSeek Harness (dsh) LLM adapter that adds Grok as a model provider. The
model list is the catalog file at
`~/.pi/agent/cache/ns-pi-provider/grok.models.json`, including a file past its
15-minute TTL. `ns-bridge models refresh grok` writes that file.
Streaming spawns the local `grok` CLI. There is no HTTP client in this package.

```yaml
- id: llm-grok
  name: 'ns-dsh-llm-grok'
  config:
    provider: grok
```

The CLI is asked for one turn (`--max-turns 1`) via `--prompt-file` and is not
given `--always-approve`, so tool calls come back to the harness. CLI tool
names (`read_file`, `list_dir`, `run_terminal_command`, `search_replace`,
`grep`, `write`) are rewritten onto harness tools before that, and those
calls are the harness tool cards. `list_dir` becomes `bash` `ls`. `glob`,
web search, and web fetch stay text: the harness has no tool for them, and
it would run a display-only call. Images are ACP blocks in the same
prompt file. The adapter advertises image input even when the catalog file
lists text only.

## Arnict

DeepSeek Harness (dsh) LLM adapter that adds Arnict as a model provider. The
model list is the catalog file at
`~/.pi/agent/cache/ns-pi-provider/arnict.models.json`, including a file past
its TTL; `NS_ARNICT_CATALOG_CACHE_DIR` points a deployment elsewhere.
`ns-bridge models refresh arnict` writes that file. Streaming posts one
`/v1/chat/completions` call to `api.arnict.com` with the stored API key
(`ARNICT_API_KEY` or `~/.ns-bridge/arnict.json`). There is no other HTTP
client in this package.

```yaml
- id: llm-arnict
  name: 'ns-dsh-llm-arnict'
  config:
    provider: arnict
```

GLM 5.3 models resolve in the 400,000-token standard window so the Harness
compacts near 383,616 tokens, while the usage ledger records the native
1,048,576-token window Arnict serves. Tool calls come back to the harness as
tool cards.

## Qoder

DeepSeek Harness (dsh) LLM adapter that adds Qoder as a model provider. The
model list is the catalog file at
`~/.pi/agent/cache/ns-pi-provider/qoder.models.json`, including a file past
its TTL. `NS_QODER_CATALOG_CACHE_DIR` points a deployment elsewhere.
`ns-bridge models refresh qoder` writes that file. Streaming calls Qoder's
model server directly (OpenAI-style SSE) from this process. Auth is
`qodercli login` or `QODER_PERSONAL_ACCESS_TOKEN`. The host executes tools.
This package does not.

```yaml
- id: llm-qoder
  name: 'ns-dsh-llm-qoder'
  config:
    provider: qoder
```
