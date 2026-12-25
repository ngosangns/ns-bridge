// Model checks every model under formal/ with TLA-ts. See formal/README.md.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const cli = fileURLToPath(new URL("../node_modules/tla/dist/cli.js", import.meta.url));
const formal = new URL("../formal/", import.meta.url);

// A `name.tla.ts` file is one model. A folder with `src/` is a model of async
// code: TLA-ts runs its exported async functions as calls that overlap.
const models = readdirSync(formal, { withFileTypes: true }).flatMap((entry) => {
  if (entry.name.endsWith(".tla.ts")) return [`formal/${entry.name}`];
  return entry.isDirectory() && existsSync(new URL(`${entry.name}/src`, formal)) ? [`formal/${entry.name}/src`] : [];
});
let failed = models.length === 0;

for (const model of models) {
  const started = Date.now();
  const run = spawnSync(process.execPath, [cli, model], { cwd: root, encoding: "utf8", timeout: 60_000 });
  const output = `${run.stdout}${run.stderr}`;
  // Exit 0 can still mean that an export was never called.
  const skipped = /tla-ts (calls no|checks \d+ of|can't check)/.test(output);
  const ok = run.status === 0 && !skipped && output.includes("No error has been found");
  const states = /([\d,]+) distinct states found, 0 states left/.exec(output)?.[1] ?? "?";
  console.log(`${ok ? "ok  " : "FAIL"} ${model}: ${states} states, ${((Date.now() - started) / 1000).toFixed(1)} s`);
  if (!ok) {
    failed = true;
    console.log(output || String(run.error));
  }
}
process.exit(failed ? 1 : 0);
