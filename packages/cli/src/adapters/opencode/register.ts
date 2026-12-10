/**
 * Registers ns-bridge's providers in an OpenCode server. The plugin SDK is
 * passed in, not imported: OpenCode serves `@opencode/plugin` to plugins at
 * runtime, so only `index.ts` names it and this file stays testable.
 */

import { statSync } from "node:fs";
import { type CatalogPaths, catalogPaths, readCatalogs } from "../../catalog.js";
import { type ProviderSelection, readSelectionFile, resolveSelection, selectionPath } from "../../selection.js";
import { setUsageHost } from "../../util/index.js";
import { type OpencodeProviderPlan, planOpencodeProviders } from "./plan.js";
import { LOOPBACK_HOST, type LocalServer, startLocalServer } from "./server.js";

/** What the plugin needs from `@opencode/plugin` and its setup context. */
export interface OpencodeSdk {
  Provider: {
    ID: { make(value: string): unknown };
    Info: { empty(id: never): Record<string, unknown> };
  };
  Model: {
    ID: { make(value: string): unknown };
    Info: { default(providerID: never, id: never): Record<string, unknown> };
  };
}

export interface OpencodeContext {
  provider: {
    transform(callback: (editor: { add(input: { info: never; models: never[] }): void }) => void): Promise<unknown>;
    reload(): Promise<void>;
  };
}

export interface RegisterOptions {
  env?: NodeJS.ProcessEnv;
  catalogPaths?: CatalogPaths;
  /** How often the catalog files are checked for a refresh. */
  pollMs?: number;
  startServer?: () => Promise<LocalServer>;
}

export const CATALOG_POLL_MS = 30_000;

/** The files whose change alters what is registered: the catalogs and the on/off switch. */
function stateFiles(paths: CatalogPaths, env: NodeJS.ProcessEnv): string[] {
  return [...Object.values(paths), selectionPath(env)];
}

/** Changes whenever a watched file is written, created, or removed. */
function signature(files: readonly string[]): string {
  return files
    .map((file) => {
      try {
        return statSync(file).mtimeMs;
      } catch {
        return 0;
      }
    })
    .join(":");
}

function currentPlans(paths: CatalogPaths, env: NodeJS.ProcessEnv): OpencodeProviderPlan[] {
  const selection: ProviderSelection = resolveSelection(readSelectionFile(selectionPath(env)), env);
  const wanted = (Object.keys(selection) as Array<keyof ProviderSelection>).filter((vendor) => selection[vendor]);
  return planOpencodeProviders(readCatalogs(paths, wanted), selection);
}

function modelInfo(sdk: OpencodeSdk, providerID: unknown, model: OpencodeProviderPlan["models"][number]) {
  const id = sdk.Model.ID.make(model.id) as never;
  const base = sdk.Model.Info.default(providerID as never, id);
  return {
    ...base,
    name: model.name,
    capabilities: { tools: true, input: model.image ? ["text", "image"] : ["text"], output: ["text"] },
    // `output_config.effort` is what bridge/anthropic reads back as the request's effort.
    variants: model.levels.map((level) => ({ id: level, body: { output_config: { effort: level } } })),
    limit: { context: model.contextWindow, output: model.maxOutputTokens },
  };
}

/** Returns the cleanup OpenCode runs when the plugin unloads. */
export async function registerOpencodeProviders(
  sdk: OpencodeSdk,
  ctx: OpencodeContext,
  options: RegisterOptions = {},
): Promise<() => Promise<void>> {
  const env = options.env ?? process.env;
  const paths = options.catalogPaths ?? catalogPaths(env);
  setUsageHost("opencode");
  const server = await (options.startServer ?? startLocalServer)();

  // Transforms replay on every registry rebuild, so they read this snapshot and
  // never touch the disk; a refresh swaps the snapshot, then reloads.
  let plans = currentPlans(paths, env);
  await ctx.provider.transform((editor) => {
    for (const plan of plans) {
      const providerID = sdk.Provider.ID.make(plan.vendor);
      const info = {
        ...sdk.Provider.Info.empty(providerID as never),
        name: `ns-bridge ${plan.vendor}`,
        activation: "enabled",
        package: "@opencode/ai/providers/anthropic",
        settings: { baseURL: `http://${LOOPBACK_HOST}:${server.port}/${plan.vendor}/v1`, apiKey: server.token },
      };
      editor.add({
        info: info as never,
        models: plan.models.map((model) => modelInfo(sdk, providerID, model)) as never[],
      });
    }
  });

  const files = stateFiles(paths, env);
  let seen = signature(files);
  const timer = setInterval(() => {
    const next = signature(files);
    if (next === seen) return;
    seen = next;
    plans = currentPlans(paths, env);
    ctx.provider.reload().catch(() => {});
  }, options.pollMs ?? CATALOG_POLL_MS);
  timer.unref();

  return async () => {
    clearInterval(timer);
    await server.close();
  };
}
