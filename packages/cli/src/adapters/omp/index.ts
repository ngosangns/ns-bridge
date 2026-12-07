/**
 * OMP (oh-my-pi) extension exposing the Kiro, Arnict, and Qoder providers
 * registered by the Pi adapter.
 *
 * OMP ships `devin`, `xai`, and `xai-oauth` itself, so this plugin does not
 * register `devin` or `grok` (`/login devin`, `/login xai-oauth`). The
 * registrations are bundled into dist/hosts/omp at build time, with
 * their `@earendil-works/pi-ai*` imports redirected to ./compat (OMP's pi-ai +
 * Pi 1.0 transcript helpers). At runtime the OMP ExtensionAPI is wrapped so
 * Pi-shaped provider configs, contexts, and events map onto OMP's. Arnict
 * registers only its /arnict command until an Arnict API key (env or key file)
 * is present.
 */

import { setUsageHost } from "../../bridge/index.js";
import { registerUpdateNotice } from "../../host-update.js";
import { registerArnictProvider } from "../pi/arnict.js";
import { registerKiroProvider } from "../pi/kiro.js";
import { registerQoderProvider } from "../pi/qoder.js";

import { wrapExtensionApi } from "./adapter.js";
import { resolveProviderSelection } from "./config.js";

export {
  ARNICT_PROVIDER_ID,
  adaptProviderConfig,
  mapModelsForOmp,
  ompWindowForThreshold,
  toFetchDynamicModels,
  toOmpApiKey,
  toPiContext,
  wrapExtensionApi,
} from "./adapter.js";
export { OMP_NATIVE_PROVIDERS, resolveProviderSelection } from "./config.js";

type PiExtensionApi = Parameters<typeof registerKiroProvider>[0];

const REGISTRATIONS = [
  ["kiro", registerKiroProvider],
  ["arnict", registerArnictProvider],
  ["qoder", registerQoderProvider],
] as const;

export default async function nsOmpProvider(pi: object): Promise<void> {
  setUsageHost("omp");
  for (const [name, register] of REGISTRATIONS) {
    if (!resolveProviderSelection()[name]) continue;
    try {
      // OMP's API is wrapped into the Pi shape the shared registrations expect.
      await register(wrapExtensionApi(pi) as unknown as PiExtensionApi);
    } catch (err) {
      console.warn(
        `[ns-omp-provider] ${name} registration failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  registerUpdateNotice(pi, "OMP");
}
