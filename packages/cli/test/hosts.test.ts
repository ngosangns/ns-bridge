import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  DSH_PACKAGES,
  dshBundleDir,
  dshPatchPath,
  dshProfiles,
  dshUpdateBundleDir,
  type HostPaths,
  hostBundleDir,
  isPiBundleSource,
  opencodeConfigDir,
  opencodePluginLink,
  parseHosts,
  piSettingsPath,
  planHostCommands,
} from "../src/hosts.js";
import { PROVIDERS } from "../src/selection.js";

function tree() {
  const root = mkdtempSync(join(tmpdir(), "ns-bridge-hosts-"));
  const home = join(root, "home");
  const paths: HostPaths = { cliRoot: root, home, env: {} };
  const pi = hostBundleDir(paths, "pi");
  const omp = hostBundleDir(paths, "omp");
  const opencode = hostBundleDir(paths, "opencode");
  for (const dir of [
    pi,
    omp,
    opencode,
    ...PROVIDERS.map((provider) => dshBundleDir(paths, provider)),
    dshUpdateBundleDir(paths),
  ]) {
    mkdirSync(join(dir, "dist"), { recursive: true });
    writeFileSync(join(dir, "package.json"), "{}");
    writeFileSync(join(dir, "dist", "index.js"), "");
  }
  return { root, home, paths, pi, omp, opencode };
}

/** The `link:` specs a DSH profile gets: five providers, then the update banner. */
const LINKS = (paths: HostPaths) =>
  [...PROVIDERS.map((provider) => dshBundleDir(paths, provider)), dshUpdateBundleDir(paths)].map(
    (dir) => `link:${dir}`,
  );

function argvOf(steps: ReturnType<typeof planHostCommands>["steps"]): string[][] {
  return steps.flatMap((step) => (step.argv ? [step.argv] : []));
}

/** A profile directory the sweep would pick up: package.json is the marker. */
function makeProfile(home: string, name: string, opts: { patch?: boolean } = {}): string {
  const dir = join(home, ".dsh", "profiles", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: `dsh-profile-${name}`, private: true }));
  writeFileSync(join(dir, "cordis.patch.yml"), opts.patch === false ? "[]\n" : "# patch\n[]\n");
  return dir;
}

describe("parseHosts", () => {
  it("accepts one host, all, or nothing", () => {
    expect(parseHosts(undefined)).toEqual(["pi", "omp", "dsh"]);
    expect(parseHosts("all")).toEqual(["pi", "omp", "dsh"]);
    expect(parseHosts("dsh")).toEqual(["dsh"]);
    expect(parseHosts("opencode")).toEqual(["opencode"]);
    expect(parseHosts("nope")).toEqual({ error: "unknown host nope (expected pi, omp, dsh, opencode, or all)" });
  });

  it("adds OpenCode to a default sweep only when its config directory exists", () => {
    const { paths, home } = tree();
    expect(parseHosts(undefined, paths)).toEqual(["pi", "omp", "dsh"]);
    mkdirSync(join(home, ".config", "opencode"), { recursive: true });
    expect(parseHosts(undefined, paths)).toEqual(["pi", "omp", "dsh", "opencode"]);
    expect(parseHosts("all", paths)).toEqual(["pi", "omp", "dsh", "opencode"]);
  });

  it("finds the config directory from OPENCODE_CONFIG_DIR, then XDG_CONFIG_HOME, then ~/.config", () => {
    const { paths } = tree();
    expect(opencodeConfigDir(paths)).toBe(join(paths.home, ".config", "opencode"));
    expect(opencodeConfigDir({ ...paths, env: { XDG_CONFIG_HOME: "/x" } })).toBe(join("/x", "opencode"));
    expect(opencodeConfigDir({ ...paths, env: { XDG_CONFIG_HOME: "/x", OPENCODE_CONFIG_DIR: "/o" } })).toBe("/o");
  });
});

describe("planHostCommands install", () => {
  it("migrates Pi and OMP off the npm plugins, in that order", () => {
    const { paths, pi, omp } = tree();
    const plan = planHostCommands("install", ["pi", "omp"], undefined, paths);
    expect(plan.error).toBeUndefined();
    expect(argvOf(plan.steps)).toEqual([
      ["pi", "uninstall", "npm:@ngosangns/ns-pi-provider"],
      ["pi", "install", pi],
      ["omp", "plugin", "uninstall", "ns-omp-provider-kiro", "ns-omp-provider"],
      ["omp", "plugin", "install", omp],
    ]);
    expect(plan.steps[0]?.tolerate).toBe(true);
    expect(plan.steps[1]?.tolerate).toBeUndefined();
    expect(plan.steps[3]?.tolerate).toBe(true);
    expect(plan.steps[4]?.tolerate).toBeUndefined();
    expect(plan.notes).toEqual([]);
  });

  it("removes the npm DSH packages before linking the five provider bundles", () => {
    const { paths } = tree();
    const plan = planHostCommands("install", ["dsh"], "headless", paths);
    const [remove, link, patch] = plan.steps;
    expect(remove?.argv).toEqual(["dsh", "plugin", "--profile", "headless", "remove", ...DSH_PACKAGES]);
    expect(remove?.tolerate).toBe(true);
    expect(link?.argv).toEqual(["dsh", "plugin", "--profile", "headless", "add", ...LINKS(paths)]);
    expect(link?.tolerate).toBeUndefined();
    expect(patch?.argv).toBeUndefined();
    expect(patch?.label).toContain(dshPatchPath(paths, "headless"));
  });

  it("is idempotent: update plans the same steps as install", () => {
    const { paths } = tree();
    const install = planHostCommands("install", ["pi", "omp"], "web", paths);
    const update = planHostCommands("update", ["pi", "omp"], "web", paths);
    expect(update.steps.map((s) => ({ ...s, apply: Boolean(s.apply) }))).toEqual(
      install.steps.map((s) => ({ ...s, apply: Boolean(s.apply) })),
    );
  });

  it("applies the patch step only when the commands succeeded", () => {
    const { paths } = tree();
    const plan = planHostCommands("install", ["dsh"], "headless", paths);
    expect(plan.steps[0]?.apply).toBeUndefined();
    expect(plan.steps[1]?.apply).toBeUndefined();
    expect(typeof plan.steps[2]?.apply).toBe("function");
  });
});

describe("planHostCommands guards", () => {
  it("refuses when a bundle is missing", () => {
    const { paths, omp } = tree();
    mkdirSync(join(omp, "dist"), { recursive: true });
    writeFileSync(join(omp, "dist", "index.js"), "");
    writeFileSync(join(omp, "package.json"), "{}");
    const plan = planHostCommands("install", ["omp"], undefined, {
      ...paths,
      cliRoot: join(paths.cliRoot, "elsewhere"),
    });
    expect(plan.error).toContain("host bundles are missing");
    expect(plan.error).toContain("reinstall @ngosangns/ns-bridge");
    expect(plan.steps).toEqual([]);
  });

  it("refuses to register an extension inside an npx cache", () => {
    const { paths } = tree();
    const plan = planHostCommands("install", ["pi"], undefined, {
      ...paths,
      cliRoot: join(paths.cliRoot, "_npx", "abc123", "node_modules", "@ngosangns", "ns-bridge"),
    });
    expect(plan.error).toContain("npx cache");
    expect(plan.steps).toEqual([]);
  });

  it("lets uninstall run from anywhere, even without bundles", () => {
    const plan = planHostCommands("uninstall", ["pi"], undefined, {
      cliRoot: join(tmpdir(), "_npx", "gone"),
      home: join(tmpdir(), "nobody"),
      env: {},
    });
    expect(plan.error).toBeUndefined();
    expect(argvOf(plan.steps)).toEqual([
      ["pi", "uninstall", join(tmpdir(), "_npx", "gone", "dist", "hosts", "pi")],
      ["pi", "uninstall", "npm:@ngosangns/ns-pi-provider"],
    ]);
  });

  it("notes the missing profiles instead of erroring when none exist", () => {
    const { paths } = tree();
    const plan = planHostCommands("install", ["dsh"], undefined, paths);
    expect(plan.error).toBeUndefined();
    expect(plan.steps).toEqual([]);
    expect(plan.notes).toEqual([`# dsh skipped: no DSH profiles under ${join(paths.home, ".dsh", "profiles")}`]);
  });

  it("sweeps every discovered profile without --profile, desktop included via pnpm", () => {
    const { paths, home } = tree();
    makeProfile(home, "alpha");
    const desktop = makeProfile(home, "desktop");
    makeProfile(home, "desktop.bak-20260101"); // backup copies stay untouched
    mkdirSync(join(home, ".dsh", "profiles", "node_modules"), { recursive: true });
    mkdirSync(join(home, ".dsh", "profiles", ".hidden"), { recursive: true });
    writeFileSync(join(home, ".dsh", "profiles", ".hidden", "package.json"), "{}");
    expect(dshProfiles(join(paths.home, ".dsh"))).toEqual(["alpha", "desktop"]);

    const plan = planHostCommands("install", ["dsh"], undefined, paths, () => false);
    expect(plan.error).toBeUndefined();
    expect(plan.notes).toEqual([]);
    expect(argvOf(plan.steps)).toEqual([
      ["dsh", "plugin", "--profile", "alpha", "remove", ...DSH_PACKAGES],
      ["dsh", "plugin", "--profile", "alpha", "add", ...LINKS(paths)],
      ["pnpm", "install", "--dir", desktop],
    ]);
    const patch = plan.steps.at(-1);
    expect(patch?.argv).toBeUndefined();
    expect(patch?.label).toContain(dshPatchPath(paths, "desktop"));
    expect(plan.steps.find((step) => JSON.stringify(step.argv ?? []).includes("desktop.bak"))).toBeUndefined();
  });

  it("skips the desktop profile in a sweep while the app runs, and errors when named", () => {
    const { paths, home } = tree();
    makeProfile(home, "alpha");
    makeProfile(home, "desktop");
    const sweep = planHostCommands("install", ["dsh"], undefined, paths, () => true);
    expect(sweep.error).toBeUndefined();
    expect(sweep.notes).toEqual(["# dsh desktop skipped: quit the DeepSeek Harness app to edit it"]);
    expect(sweep.steps.every((step) => !JSON.stringify(step.argv ?? step.label ?? "").includes("desktop"))).toBe(true);

    const named = planHostCommands("install", ["dsh"], "desktop", paths, () => true);
    expect(named.steps).toEqual([]);
    expect(named.error).toBe('quit the DeepSeek Harness app to edit the "desktop" profile');
  });

  it("installs the desktop profile through its package.json and pnpm when the app is quit", () => {
    const { paths, home } = tree();
    const desktop = makeProfile(home, "desktop");
    const plan = planHostCommands("install", ["dsh"], "desktop", paths, () => false);
    expect(plan.error).toBeUndefined();
    expect(plan.notes).toEqual([]);
    const [deps, install, patch] = plan.steps;
    expect(deps?.argv).toBeUndefined();
    expect(deps?.label).toContain(desktop);
    expect(argvOf([install ?? {}])).toEqual([["pnpm", "install", "--dir", desktop]]);
    expect(patch?.label).toContain(dshPatchPath(paths, "desktop"));
  });

  it("skips DSH when no profiles exist and another host shares the plan", () => {
    const { paths } = tree();
    const plan = planHostCommands("install", ["pi", "dsh"], undefined, paths);
    expect(plan.error).toBeUndefined();
    expect(plan.steps.every((step) => step.host === "pi")).toBe(true);
    expect(plan.notes).toHaveLength(1);
    expect(plan.notes[0]).toContain("# dsh skipped: no DSH profiles");
  });
});

describe("planHostCommands uninstall", () => {
  it("removes OMP's npm plugin and the same-name bundle", () => {
    const { paths } = tree();
    const plan = planHostCommands("uninstall", ["omp"], undefined, paths);
    expect(argvOf(plan.steps)).toEqual([
      ["omp", "plugin", "uninstall", ...["ns-omp-provider-kiro", "ns-omp-provider"]],
    ]);
  });

  it("removes the five DSH packages and their patch blocks", () => {
    const { paths } = tree();
    const plan = planHostCommands("uninstall", ["dsh"], "web", paths);
    expect(argvOf(plan.steps)).toEqual([["dsh", "plugin", "--profile", "web", "remove", ...DSH_PACKAGES]]);
    expect(typeof plan.steps[1]?.apply).toBe("function");
  });
});

describe("local apply steps", () => {
  it("prunes stale Pi bundle entries and keeps the current one", () => {
    const { paths, pi } = tree();
    const settings = piSettingsPath(paths);
    mkdirSync(join(settings, ".."), { recursive: true });
    const older = join(paths.cliRoot, "old", "dist", "hosts", "pi");
    writeFileSync(
      settings,
      JSON.stringify({
        packages: [
          "npm:other-package",
          { source: older },
          "file:../relative/dist/hosts/pi",
          pi,
          `file:${pi}`,
          "/somewhere/dist/hosts/pi",
        ],
      }),
    );
    const plan = planHostCommands("install", ["pi"], undefined, paths);
    const prune = plan.steps.find((step) => step.apply);
    expect(typeof prune?.apply).toBe("function");
    const message = prune?.apply?.();
    expect(message).toBe(`${settings}: removed 3 stale local entries`);
    expect(JSON.parse(readFileSync(settings, "utf8")).packages).toEqual(["npm:other-package", pi, `file:${pi}`]);
  });

  it("leaves other Pi entries alone and reports when nothing is stale", () => {
    const { paths } = tree();
    const settings = piSettingsPath(paths);
    mkdirSync(join(settings, ".."), { recursive: true });
    writeFileSync(settings, JSON.stringify({ packages: ["npm:a", "npm:b"] }));
    const plan = planHostCommands("install", ["pi"], undefined, paths);
    const prune = plan.steps.find((step) => step.apply);
    expect(prune?.apply?.()).toBe(`${settings}: no stale local entries`);
    expect(JSON.parse(readFileSync(settings, "utf8")).packages).toEqual(["npm:a", "npm:b"]);
  });

  it("treats a missing settings file as nothing to prune", () => {
    const { paths } = tree();
    const plan = planHostCommands("install", ["pi"], undefined, paths);
    const prune = plan.steps.find((step) => step.apply);
    expect(prune?.apply?.()).toContain("no local entries to prune");
  });

  it("writes the five DSH blocks once, then reports them present", () => {
    const { paths } = tree();
    const patch = dshPatchPath(paths, "headless");
    const plan = planHostCommands("install", ["dsh"], "headless", paths);
    const ensure = plan.steps.find((step) => step.apply);
    expect(ensure?.apply?.()).toBe(`${patch}: provider blocks written`);
    const raw = readFileSync(patch, "utf8");
    for (const id of ["llm-kiro", "llm-devin", "llm-grok", "llm-arnict", "llm-qoder"]) {
      expect(raw).toContain(`- id: ${id}`);
    }
    expect(ensure?.apply?.()).toBe(`${patch}: provider blocks already present`);
  });

  it("removes the DSH blocks it wrote and keeps unrelated ones", () => {
    const { paths } = tree();
    const patch = dshPatchPath(paths, "web");
    mkdirSync(join(patch, ".."), { recursive: true });
    writeFileSync(
      patch,
      [
        "- insert:",
        "    - id: user-plugin",
        "      name: user-plugin",
        "",
        "- insert:",
        "    - id: llm-kiro",
        "      name: 'ns-dsh-llm-kiro'",
        "",
      ].join("\n"),
    );
    const plan = planHostCommands("uninstall", ["dsh"], "web", paths);
    const remove = plan.steps.find((step) => step.apply);
    expect(remove?.apply?.()).toBe(`${patch}: ns-bridge provider blocks removed`);
    const raw = readFileSync(patch, "utf8");
    expect(raw).toContain("user-plugin");
    expect(raw).not.toContain("llm-kiro");
  });
});

describe("isPiBundleSource", () => {
  it("recognises absolute, file:, and relative bundle paths only", () => {
    const base = join(tmpdir(), "settings");
    expect(isPiBundleSource("/opt/cli/dist/hosts/pi", base)).toBe(true);
    expect(isPiBundleSource("file:/opt/cli/dist/hosts/pi", base)).toBe(true);
    expect(isPiBundleSource("../cli/dist/hosts/pi", base)).toBe(true);
    expect(isPiBundleSource("./cli/dist/hosts/pi", base)).toBe(true);
    expect(isPiBundleSource("dist/hosts/pi", base)).toBe(true);
    expect(isPiBundleSource("npm:@ngosangns/ns-pi-provider", base)).toBe(false);
    expect(isPiBundleSource("git:github.com/x/y", base)).toBe(false);
    expect(isPiBundleSource("/opt/cli/dist/hosts/pi-other", base)).toBe(false);
  });
});

describe("opencode host", () => {
  function run(action: "install" | "update" | "uninstall", paths: HostPaths) {
    const plan = planHostCommands(action, ["opencode"], undefined, paths);
    expect(plan.error).toBeUndefined();
    const results = plan.steps.map((step) => step.apply?.());
    return { plan, results };
  }

  it("links the bundle into plugins/, and a second install changes nothing", () => {
    const { paths, opencode } = tree();
    const link = opencodePluginLink(paths);
    const first = run("install", paths);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readlinkSync(link)).toBe(opencode);
    expect(first.results[0]).toMatch(/linked to/);
    expect(first.plan.notes[0]).toContain("opencode service restart");
    expect(run("update", paths).results[0]).toBe(`${link}: already linked`);
  });

  it("re-points a link left by an older ns-bridge copy", () => {
    const { paths, opencode, root } = tree();
    const old = join(root, "old", "dist", "hosts", "opencode");
    mkdirSync(old, { recursive: true });
    const link = opencodePluginLink(paths);
    mkdirSync(join(link, ".."), { recursive: true });
    symlinkSync(old, link, "dir");
    expect(run("install", paths).results[0]).toMatch(/relinked/);
    expect(readlinkSync(link)).toBe(opencode);
  });

  it("refuses to replace a plugin of the same name that is not an ns-bridge link", () => {
    const { paths, root } = tree();
    const link = opencodePluginLink(paths);
    const foreign = join(root, "foreign-plugin");
    mkdirSync(foreign, { recursive: true });
    mkdirSync(join(link, ".."), { recursive: true });
    symlinkSync(foreign, link, "dir");
    const { results } = run("install", paths);
    expect(results[0]).toEqual({ error: expect.stringContaining("not an ns-bridge link") });
    expect(readlinkSync(link)).toBe(foreign);
    // Uninstall leaves it too.
    expect(run("uninstall", paths).results[0]).toMatch(/left alone/);
    expect(existsSync(link)).toBe(true);
  });

  it("uninstall removes only its own link and tolerates none", () => {
    const { paths } = tree();
    expect(run("uninstall", paths).results[0]).toMatch(/not linked/);
    run("install", paths);
    expect(run("uninstall", paths).results[0]).toMatch(/removed/);
    expect(existsSync(opencodePluginLink(paths))).toBe(false);
  });

  it("refuses an install when the bundle is missing, but lets uninstall run", () => {
    const { paths, opencode } = tree();
    writeFileSync(join(opencode, "dist", "index.js"), "");
    const missing: HostPaths = { ...paths, cliRoot: join(paths.cliRoot, "gone") };
    expect(planHostCommands("install", ["opencode"], undefined, missing).error).toMatch(/host bundles are missing/);
    expect(planHostCommands("uninstall", ["opencode"], undefined, missing).error).toBeUndefined();
  });

  it("names the ns-bridge providers an existing opencode.json already defines, without editing it", () => {
    const { paths } = tree();
    const dir = opencodeConfigDir(paths);
    mkdirSync(dir, { recursive: true });
    const config = JSON.stringify({ provider: { kiro: {}, other: {} }, providers: { grok: {} } });
    writeFileSync(join(dir, "opencode.json"), config);
    const note = planHostCommands("install", ["opencode"], undefined, paths).notes.find((line) =>
      line.includes("also defines"),
    );
    expect(note).toContain("kiro, grok");
    expect(readFileSync(join(dir, "opencode.json"), "utf8")).toBe(config);
  });
});
