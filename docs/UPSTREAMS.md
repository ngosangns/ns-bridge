# Upstream sync points

Code under `packages/cli/src/` is adapted from these MIT projects (see `NOTICE`). When
syncing, diff each upstream from the recorded point and port what fits.

| Area | Upstream | Last synced | Notes |
|------|----------|-------------|-------|
| `vendors/grok/` | [ankitchouhan1020/pi-grok-sdk](https://github.com/ankitchouhan1020/pi-grok-sdk) | `45fde95` (post-v0.2.1) | Local: transcript system prompt, ACP agent→client requests, visible tool activity + bridge note (0.2.2). Upstream unchanged as of 2026-10-08. |
| Pi API | [`@earendil-works/pi-ai` / `pi-coding-agent`](https://github.com/earendil-works/pi) | dev `^1.7.0`; notes last checked on `1.1.0` | No provider-API breaking changes in 1.0.1–1.1.0. |

The Kiro protocol (`vendors/kiro`, from mikeyobrien/pi-provider-kiro) is tracked in the repo-root
`.upstream-sync.json`. The Devin protocol (`vendors/devin`) comes from oh-my-pi's Devin provider; see
[devin-core.md](devin-core.md).

Patterns only (no vendored code): `grok-pi` (luongnv89/pi-extensions), Pi docs/examples.
Kiro and Devin protocol code is shared across hosts in `packages/cli/src/vendors/kiro` and
`packages/cli/src/vendors/devin` of this monorepo; sync those upstreams there, not here.
