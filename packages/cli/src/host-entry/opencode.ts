/**
 * OpenCode host bundle entry. Build-only: scripts/build.mjs compiles this into
 * dist/hosts/opencode/dist/index.js, which `ns-bridge install opencode` links
 * into OpenCode's plugins directory.
 */
export { default } from "../adapters/opencode/index.js";
