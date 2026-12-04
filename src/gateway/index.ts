/**
 * Cacheproof Gateway — Entrypoint & CLI Runner
 */

export * from "./lru";
export * from "./canonicalize";
export * from "./proxy";

import { VERSION } from "../version";
import { createGatewayServer } from "./proxy";

export function startGatewayCli(argv: string[]): void {
  let port = 8320;
  let upstream = "https://api.openai.com";
  let provider = "openai";

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const nextVal = argv[i + 1];
    if (arg === "--port" && nextVal !== undefined) {
      port = parseInt(nextVal, 10);
      i++;
    } else if (arg === "--upstream" && nextVal !== undefined) {
      upstream = nextVal;
      i++;
    } else if (arg === "--provider" && nextVal !== undefined) {
      provider = nextVal;
      i++;
    }
  }

  const server = createGatewayServer({
    port,
    upstreamUrl: upstream,
    targetProvider: provider,
  });

  server.listen(port, "127.0.0.1", () => {
    console.log(
      `[cacheproof-gateway] v${VERSION} listening on http://127.0.0.1:${port} -> ${upstream} (${provider})`
    );
  });
}
