/**
 * Built by esbuild into one file. The typecheck project excludes this module
 * so it does not compile the provider sources. `ns-bridge models refresh`
 * and `ns-bridge kiro profile` are the only commands that load the result.
 */
import { refreshArnictModels } from "./adapters/pi/arnict.js";
import { refreshDevinModels } from "./adapters/pi/devin.js";
import { refreshGrokModels } from "./adapters/pi/grok.js";
import { refreshKiroModels } from "./adapters/pi/kiro.js";
import { refreshQoderModels } from "./adapters/pi/qoder.js";
import type { KiroAccountOps } from "./kiro-account.js";
import type { KiroProfileOps } from "./kiro-profile.js";
import type { ModelRefresh } from "./refresh.js";
import {
  getKiroProfileOverride,
  hasCachedKiroProfileCatalog,
  KIRO_ACCOUNTS_DIR,
  KIRO_PROFILE_SELECTION_PATH,
  listKiroAccounts,
  listKiroProfiles,
  removeKiroAccount,
  resolveKiroProfileArn,
  resolveKiroRequestCredentials,
  saveKiroAccount,
  useKiroAccount,
  writeKiroProfileSelection,
} from "./vendors/kiro/index.js";

export function createBundledRefresh(): ModelRefresh {
  return {
    kiro: async () => {
      const refreshed = await refreshKiroModels({ force: true });
      return { count: refreshed.models.length, detail: `region=${refreshed.region}` };
    },
    devin: async () => {
      const refreshed = await refreshDevinModels({ force: true });
      return { count: refreshed.models.length };
    },
    grok: async () => {
      const refreshed = await refreshGrokModels({ force: true });
      return { count: refreshed.models.length, detail: `source=${refreshed.source}` };
    },
    arnict: async () => {
      const refreshed = await refreshArnictModels({ force: true, allowNetwork: true });
      return {
        count: refreshed.models.length,
        // Core error messages are already redacted; the key never reaches detail.
        detail: refreshed.error ? `source=${refreshed.source} error=${refreshed.error}` : `source=${refreshed.source}`,
      };
    },
    qoder: async () => {
      const refreshed = await refreshQoderModels({ force: true, allowNetwork: true });
      return {
        count: refreshed.models.length,
        detail: refreshed.error ? `source=${refreshed.source} error=${refreshed.error}` : `source=${refreshed.source}`,
      };
    },
  };
}

export function createBundledKiroProfiles(): KiroProfileOps {
  return {
    list: async () => {
      const credentials = await resolveKiroRequestCredentials(process.env.KIRO_API_KEY?.trim() || undefined);
      const auth = { accessToken: credentials.accessToken, region: credentials.region };
      const profiles = await listKiroProfiles(auth);
      const override = getKiroProfileOverride();
      const arn = await resolveKiroProfileArn(auth, credentials.profileArn);
      return {
        profiles,
        active: { arn, source: override?.source ?? "login" },
        ...(credentials.profileArn ? { loginArn: credentials.profileArn } : {}),
      };
    },
    select: writeKiroProfileSelection,
    hasCatalog: hasCachedKiroProfileCatalog,
    selectionPath: KIRO_PROFILE_SELECTION_PATH,
  };
}

export function createBundledKiroAccounts(): KiroAccountOps {
  return {
    list: () => listKiroAccounts(),
    save: (name, options) => saveKiroAccount(name, options),
    use: (name, options) => useKiroAccount(name, options),
    remove: (name) => removeKiroAccount(name),
    dir: KIRO_ACCOUNTS_DIR,
  };
}
