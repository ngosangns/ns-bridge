/**
 * OpenCode (V2) plugin exposing kiro, devin, grok, arnict, and qoder.
 *
 * Each provider is OpenCode's own `anthropic` package pointed at a loopback
 * server that runs inside the OpenCode server process (`server.ts`), so no
 * daemon and no fixed port. The server is the same one `ns-bridge serve` runs
 * for ZCode. Build-only entry: scripts/build.mjs bundles this into
 * dist/hosts/opencode/dist/index.js, which `ns-bridge install opencode` links
 * into OpenCode's plugins directory.
 */

import { Model, Plugin, Provider } from "@opencode/plugin";
import { type OpencodeContext, type OpencodeSdk, registerOpencodeProviders } from "./register.js";

const sdk = { Model, Provider } as unknown as OpencodeSdk;

export default Plugin.define({
  id: "ns-bridge",
  setup: (ctx) => registerOpencodeProviders(sdk, ctx as unknown as OpencodeContext),
});
