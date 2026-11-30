/**
 * esbuild plugin for the prebuilt OMP host bundle, which compiles the Pi
 * adapter's sources for OMP:
 *
 * - `@earendil-works/pi-ai` and `/compat`  → adapters/omp/compat/pi-ai.ts
 * - `@earendil-works/pi-ai/oauth`           → adapters/omp/compat/pi-ai-oauth.ts
 * - `@earendil-works/pi-coding-agent`       → adapters/omp/compat/pi-coding-agent.ts (types only)
 *
 * Any other Pi specifier is a hard build error, so a Pi adapter change that
 * needs a new shim fails here rather than at OMP load time.
 */
import { resolve } from "node:path";

export function createPiCompatPlugin(cliRoot) {
  const compat = (file) => resolve(cliRoot, "src/adapters/omp/compat", file);
  const aliases = new Map([
    ["@earendil-works/pi-ai", compat("pi-ai.ts")],
    ["@earendil-works/pi-ai/compat", compat("pi-ai.ts")],
    ["@earendil-works/pi-ai/oauth", compat("pi-ai-oauth.ts")],
    ["@earendil-works/pi-coding-agent", compat("pi-coding-agent.ts")],
  ]);

  return {
    name: "pi-to-omp-compat",
    setup(b) {
      b.onResolve({ filter: /^@(earendil-works|mariozechner)\/pi-/ }, (args) => {
        const target = aliases.get(args.path.replace(/^@mariozechner\//, "@earendil-works/"));
        if (target) return { path: target };
        return {
          errors: [
            {
              text: `no OMP compat shim for "${args.path}" (imported from ${args.importer}); add one in src/adapters/omp/compat and scripts/pi-compat-plugin.mjs`,
            },
          ],
        };
      });
    },
  };
}
