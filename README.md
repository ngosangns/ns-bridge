# ns-bridge

Use Kiro, Devin, Grok, Arnict, and Qoder models inside [Pi](https://pi.dev),
[OMP](https://github.com/can1357/oh-my-pi), [OpenCode](https://opencode.ai),
[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH), and ZCode.

```text
 Pi / OMP / DSH                OpenCode                    ZCode
       |                          |                          |
       | load extension           | load plugin              | HTTP (Anthropic API)
       v                          v                          v
+---------------+        +------------------+       +------------------+
| Host adapter  |        | Plugin starts a  |       | `ns-bridge serve`|
| (in the host) |        | local server     |       | (own process)    |
+-------+-------+        +--------+---------+       +--------+---------+
        |                         |                          |
        +------------+------------+--------------------------+
                     v
            +-----------------+
            |  Vendor cores   |   protocol, login, token refresh
            +--------+--------+
                     |
                     v
     Kiro | Devin | Grok | Arnict | Qoder APIs
```

Pi, OMP, and DSH run the vendor protocol inside the host process. OpenCode and
ZCode call a local server that runs it. `ns-bridge` registers the extensions
and writes the model catalogs that the hosts read.

## Quick start

```bash
npm install -g @ngosangns/ns-bridge
ns-bridge install          # Pi + OMP + every DSH profile (+ OpenCode if set up)
ns-bridge models refresh   # write the model catalogs
```

Add `--dry-run` to any command that changes files to preview it.

| Command | What it does |
| --- | --- |
| `ns-bridge install [host]` | Register the extension with a host |
| `ns-bridge models list` / `refresh [vendor]` | Show or rewrite model catalogs |
| `ns-bridge providers disable <host> <vendor>` | Switch a vendor off for a host |
| `ns-bridge usage` | Show cache hits and tokens |
| `ns-bridge update` / `update-check <mode>` | Update the CLI, or set update notices |

## Sign in

Each host reuses the session that the vendor's own CLI leaves on your machine.

| Vendor | Sign in |
| --- | --- |
| Kiro | `kiro-cli login`, or set `KIRO_API_KEY` |
| Devin | `devin auth login`, or `/login devin` in Pi |
| Grok | `grok login`, or set `XAI_API_KEY` |
| Qoder | `qodercli login`, or set `QODER_PERSONAL_ACCESS_TOKEN` |
| Arnict | `ns-bridge arnict login`, or set `ARNICT_API_KEY` |

## Hosts

| Host | Install | Vendors |
| --- | --- | --- |
| Pi | `ns-bridge install pi` | kiro, devin, grok, arnict, qoder |
| OMP | `ns-bridge install omp` | kiro, arnict, qoder. OMP has its own `devin` and `xai`. |
| OpenCode (V2) | `ns-bridge install opencode` | kiro, devin, grok, arnict, qoder |
| DSH | `ns-bridge install dsh [--profile <name>]` | kiro, devin, grok, arnict, qoder. Without `--profile`, every profile. Quit the app to include `desktop`. |
| ZCode | `ns-bridge zcode setup` | kiro, devin, grok, arnict |

Pick a model with, for example, `pi --model kiro/claude-sonnet-4-6`.
In OpenCode, add the effort as a suffix: `kiro/claude-sonnet-4-6#high`.

### How OpenCode and ZCode connect

These two hosts speak the Anthropic Messages API. They call a local server
that runs the vendor protocol.

```text
 OpenCode / ZCode        Local server (127.0.0.1)         Vendor API
        |                          |                          |
        |  1. POST /<vendor>/v1/messages (token)              |
        |------------------------->|                          |
        |                          |  2. vendor protocol      |
        |                          |------------------------->|
        |                          |  3. stream               |
        |                          |<-------------------------|
        |  4. Anthropic-style      |                          |
        |     stream               |                          |
        |<-------------------------|                          |
```

- **OpenCode:** the server runs inside the OpenCode process on a random port. Nothing stays running after OpenCode exits.
- **ZCode:** run `ns-bridge serve`, or let `ns-bridge zcode setup` install a launch agent on macOS. Quit ZCode before `setup` or `remove`, then restart it.

## Model catalogs

Hosts only read catalogs. They never refresh them.

```text
+-------------------+  1. fetch models   +--------------------+
| ns-bridge         | -----------------> | Vendor model APIs  |
| models refresh    |                    +--------------------+
+---------+---------+
          | 2. write
          v
+-------------------+  3. read    +-------------------------------+
| Catalog files     | ----------> | Pi, OMP, OpenCode, DSH, ZCode |
+-------------------+             +-------------------------------+
```

If a vendor is unreachable, the refresh prints the reason and keeps the old file.

## Update notices

Pi, OMP, and DSH check npm once a day. Set the mode with `ns-bridge update-check`:

| Mode | Behavior |
| --- | --- |
| `notify` (default) | Show a notice. Run `ns-bridge update` yourself. |
| `auto` | Update in the background (global npm installs only). Restart the host afterward. |
| `off` | Check nothing. `CI`, `PI_OFFLINE`, and `NS_BRIDGE_UPDATE_CHECK` also turn it off. |

## Development

```bash
git clone git@github.com:ngosangns/ns-bridge.git
cd ns-bridge && pnpm install && pnpm -r build && pnpm test
```

See [DEVELOPER.md](DEVELOPER.md) for the layers, tests, and release steps.

## Limits

The Kiro and Devin runtime APIs are reverse-engineered and have no public
specification. The vendors can change them without notice. Using them from a
client that is not their own is outside the supported path. Check your own
agreement first.

## Credit

See [NOTICE](NOTICE). The Kiro protocol is a port of
[pi-provider-kiro](https://github.com/mikeyobrien/pi-provider-kiro) (MIT). The
Devin protocol is ported from [oh-my-pi](https://github.com/can1357/oh-my-pi) (MIT).
