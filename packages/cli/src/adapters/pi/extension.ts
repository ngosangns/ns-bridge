/**
 * ns-pi-provider — unified Pi extension registering kiro, devin, grok, arnict, and qoder.
 * Loads gracefully when credentials are missing (fallback models + login hooks).
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { setUsageHost } from "../../bridge/index.js";
import { registerUpdateNotice } from "../../host-update.js";
import { resolveProviderSelection } from "../../selection.js";
import { ARNICT_PROVIDER_ID, refreshArnictModels, registerArnictProvider } from "./arnict/register.js";
import { DEVIN_PROVIDER_ID, devinCatalogStatus, refreshDevinModels, registerDevinProvider } from "./devin/register.js";
import { GROK_PROVIDER_ID, refreshGrokModels, registerGrokProvider } from "./grok/register.js";
import { KIRO_PROVIDER_ID, kiroCatalogStatus, refreshKiroModels, registerKiroProvider } from "./kiro/register.js";
import { QODER_PROVIDER_ID, refreshQoderModels, registerQoderProvider } from "./qoder/register.js";
import { getDefaultCatalogCache } from "./shared/index.js";

export interface NsPiProviderOptions {
  /** Skip individual providers when false. Default: all enabled. */
  kiro?: boolean;
  devin?: boolean;
  grok?: boolean;
  arnict?: boolean;
  qoder?: boolean;
}

export async function registerAllProviders(pi: ExtensionAPI, options: NsPiProviderOptions = {}): Promise<void> {
  // First caller wins, so ns-omp-provider keeps its own label.
  setUsageHost("pi");
  const enableKiro = options.kiro !== false;
  const enableDevin = options.devin !== false;
  const enableGrok = options.grok !== false;
  const enableArnict = options.arnict !== false;
  const enableQoder = options.qoder !== false;

  if (enableKiro) {
    try {
      await registerKiroProvider(pi);
    } catch (err) {
      console.warn(`[ns-pi-provider] kiro registration failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (enableDevin) {
    try {
      await registerDevinProvider(pi);
    } catch (err) {
      console.warn(`[ns-pi-provider] devin registration failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (enableGrok) {
    try {
      await registerGrokProvider(pi);
    } catch (err) {
      console.warn(`[ns-pi-provider] grok registration failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (enableArnict) {
    try {
      await registerArnictProvider(pi);
    } catch (err) {
      console.warn(`[ns-pi-provider] arnict registration failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (enableQoder) {
    try {
      await registerQoderProvider(pi);
    } catch (err) {
      console.warn(`[ns-pi-provider] qoder registration failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  pi.registerCommand("ns-pi", {
    description: "ns-pi-provider: /ns-pi refresh | status",
    handler: async (args, ctx) => {
      const parts = args.trim().split(/\s+/).filter(Boolean);
      const action = (parts[0] || "status").toLowerCase();
      const target = (parts[1] || "all").toLowerCase();

      if (action === "status") {
        // Kiro and Devin catalogs live in their vendor cores (shared with the
        // OMP and DeepSeek Harness adapters); Grok's and Arnict's in this package's cache.
        const cache = getDefaultCatalogCache();
        const grok = cache.lookup(GROK_PROVIDER_ID);
        const arnict = cache.lookup(ARNICT_PROVIDER_ID);
        const qoder = cache.lookup(QODER_PROVIDER_ID);
        const lines = [
          kiroCatalogStatus(),
          devinCatalogStatus(),
          grok.hit
            ? `${GROK_PROVIDER_ID}: ${grok.snapshot.models.length} model(s) cached (age ${Math.round((Date.now() - grok.snapshot.fetchedAt) / 1000)}s)`
            : `${GROK_PROVIDER_ID}: no cache (${grok.reason})`,
          arnict.hit
            ? `${ARNICT_PROVIDER_ID}: ${arnict.snapshot.models.length} model(s) cached (age ${Math.round((Date.now() - arnict.snapshot.fetchedAt) / 1000)}s)`
            : `${ARNICT_PROVIDER_ID}: no cache (${arnict.reason})`,
          qoder.hit
            ? `${QODER_PROVIDER_ID}: ${qoder.snapshot.models.length} model(s) cached (age ${Math.round((Date.now() - qoder.snapshot.fetchedAt) / 1000)}s)`
            : `${QODER_PROVIDER_ID}: no cache (${qoder.reason})`,
        ];
        ctx.ui.notify(lines.join("\n"), "info");
        return;
      }

      if (action === "refresh") {
        const which = target === "all" ? "" : ` ${target}`;
        ctx.ui.notify(`Refresh model catalogs with \`ns-bridge models refresh${which}\`.`, "info");
        return;
      }

      ctx.ui.notify("Usage: /ns-pi status | refresh [all|kiro|devin|grok|arnict|qoder]", "warning");
    },
  });
}

export default async function nsPiProviderExtension(pi: ExtensionAPI): Promise<void> {
  await registerAllProviders(pi, resolveProviderSelection());
  registerUpdateNotice(pi, "Pi");
}

export {
  ARNICT_PROVIDER_ID,
  DEVIN_PROVIDER_ID,
  GROK_PROVIDER_ID,
  KIRO_PROVIDER_ID,
  QODER_PROVIDER_ID,
  refreshArnictModels,
  refreshDevinModels,
  refreshGrokModels,
  refreshKiroModels,
  refreshQoderModels,
  registerArnictProvider,
  registerDevinProvider,
  registerGrokProvider,
  registerKiroProvider,
  registerQoderProvider,
};
