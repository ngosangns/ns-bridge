/**
 * The loopback Anthropic-Messages server the OpenCode providers point at. It
 * lives and dies with the OpenCode server process: an ephemeral port, a random
 * token held only in memory, and no log line, so neither leaves the process.
 */

import { randomBytes } from "node:crypto";
import type { Server } from "node:http";
import { createAnthropicServer } from "../../bridge/anthropic/index.js";
import { createBundledBackends } from "../local/backends.js";

export interface LocalServer {
  port: number;
  token: string;
  close(): Promise<void>;
}

export const LOOPBACK_HOST = "127.0.0.1";

export async function startLocalServer(): Promise<LocalServer> {
  const token = randomBytes(24).toString("hex");
  const server: Server = createAnthropicServer({ backends: createBundledBackends(), token });
  const listening = Promise.withResolvers<void>();
  server.once("error", listening.reject);
  server.listen(0, LOOPBACK_HOST, () => {
    server.off("error", listening.reject);
    listening.resolve();
  });
  await listening.promise;
  const address = server.address();
  if (typeof address !== "object" || address === null) throw new Error("local server has no port");
  return {
    port: address.port,
    token,
    close: () => {
      const closed = Promise.withResolvers<void>();
      server.close(() => closed.resolve());
      server.closeAllConnections();
      return closed.promise;
    },
  };
}
