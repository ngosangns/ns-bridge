# The bridge (`packages/cli/src/bridge`)

The host-neutral half of [ns-bridge](https://github.com/ngosangns/ns-bridge): the
vocabulary every vendor core speaks, and one bridge per host family that turns
that vocabulary into the host's own types.

## The vocabulary (`bridge/types.ts`)

`BridgeMessage`, `BridgeTool`, `BridgeContext`, `BridgeStreamEvent`,
`BridgeUsage`, `BridgeEffort`, `BridgeStopReason`. The Kiro and Devin cores (and the others) emit this shape structurally — their
own request and event types are assignable to it (each core's
`vocabulary.test.ts` pins that). The bridge never imports a vendor core at
runtime.

## Pi-family bridge (`bridge/pi`)

For hosts built on Pi's provider API: Pi itself and OMP. Typed against
structural `*Like` shapes, so it serves both `@earendil-works/pi-ai` and
`@oh-my-pi/pi-ai` without importing either.

| Export | Does |
| --- | --- |
| `toBridgeContext`, `toBridgeMessages`, `toBridgeTools` | Pi context in: system prompt (string or OMP's `string[]`), messages, tools |
| `streamToPi` | Vendor events out, as the host's `AssistantMessageEventStream` |
| `toBridgeEffort`, `toPiThinkingLevelMap`, `toOmpThinking` | Reasoning effort, both directions |
| `getCurrentSystemPrompt`, `getCurrentTools`, `withoutInitialSystemMessage` | Pi 1.0 transcript helpers OMP does not ship |

## Harness bridge (`bridge/dsh`)

For the DeepSeek Harness (`@deepseek-ai/dsh-llm`, an optional peer).

| Export | Does |
| --- | --- |
| `toBridgeMessagesFromDsh` | Harness messages in (dsh 0.2 tool-role messages and dsh 0.1 `tool-result` blocks), images through the attachment store |
| `streamToDsh`, `toDshUsage` | Vendor events out, as Harness `StreamChunk`s |

## Adding a vendor or a host

A new vendor is a core under `vendors/` that emits `BridgeStreamEvent`s; every
host gets it through the existing bridges. A new host is one bridge here; every
vendor gets it for free. Host adapters stay glue: credentials come from the vendor core,
translation from here. `ns-bridge models refresh` writes the catalog
files the adapters read.
