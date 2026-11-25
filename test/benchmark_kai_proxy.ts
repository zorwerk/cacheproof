/**
 * Cacheproof v0.2 Gateway Benchmark against Kai's createGatewayServer (proxy.ts)
 */

import http from "node:http";
import { AddressInfo } from "node:net";
import { createGatewayServer } from "../dist/gateway/proxy";
import { MemoryLruCache } from "../dist/gateway/lru";

export interface BenchmarkMetrics {
  directTtftMs: number;
  missTtftAvgMs: number;
  missOverheadMs: number;
  hitTtftMs: number;
  hitTotalMs: number;
  astShuffleHit: boolean;
  astShuffleHitTtftMs: number;
  headersVerified: boolean;
  headers: Record<string, string>;
}

export function startMockUpstream(): Promise<{ server: http.Server; port: number; url: string }> {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (req.method === "POST") {
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          "connection": "keep-alive",
        });

        // Immediate first chunk (TTFT)
        res.write('data: {"id":"chatcmpl-test","choices":[{"delta":{"role":"assistant","content":"Hello"}}]}\n\n');

        setTimeout(() => {
          res.write('data: {"id":"chatcmpl-test","choices":[{"delta":{"content":" world!"}}]}\n\n');
          res.write("data: [DONE]\n\n");
          res.end();
        }, 5);
      } else {
        res.writeHead(404);
        res.end();
      }
    });

    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as AddressInfo).port;
      resolve({ server, port, url: `http://127.0.0.1:${port}` });
    });
  });
}

const clientAgent = new http.Agent({ keepAlive: true, maxSockets: 50 });

function postRequest(
  url: string,
  body: Record<string, unknown>
): Promise<{ ttftMs: number; totalMs: number; statusCode: number; headers: http.IncomingHttpHeaders; bodyText: string }> {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const parsedUrl = new URL(url);
    const startTime = performance.now();
    let ttftMs = 0;
    const chunks: Buffer[] = [];

    const req = http.request(
      parsedUrl,
      {
        method: "POST",
        agent: clientAgent,
        headers: {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(data),
        },
      },
      (res) => {
        res.once("data", (chunk: Buffer) => {
          ttftMs = performance.now() - startTime;
          chunks.push(chunk);
        });

        res.on("data", (chunk: Buffer) => {
          chunks.push(chunk);
        });

        res.on("end", () => {
          const totalMs = performance.now() - startTime;
          if (ttftMs === 0) ttftMs = totalMs;
          resolve({
            ttftMs,
            totalMs,
            statusCode: res.statusCode || 0,
            headers: res.headers,
            bodyText: Buffer.concat(chunks).toString("utf8"),
          });
        });
      }
    );

    req.on("error", reject);
    req.write(data);
    req.end();
  });
}

export async function runProxyBenchmark(iterations = 50): Promise<BenchmarkMetrics> {
  const mock = await startMockUpstream();
  const cache = new MemoryLruCache(5000);

  const gateway = createGatewayServer({
    upstreamUrl: mock.url,
    cache,
  });

  const gatewayPort = await new Promise<number>((resolve) => {
    gateway.listen(0, "127.0.0.1", () => {
      resolve((gateway.address() as AddressInfo).port);
    });
  });

  const gatewayUrl = `http://127.0.0.1:${gatewayPort}/v1/chat/completions`;

  try {
    const payloadA = {
      model: "gpt-4o",
      messages: [
        { role: "system", content: "You are a concise engineering assistant." },
        { role: "user", content: "Explain deterministic cache keys." },
      ],
      temperature: 0,
      stream: true,
    };

    const payloadB = {
      temperature: 0,
      stream: true,
      messages: [
        { content: "You are a concise engineering assistant.", role: "system" },
        { content: "Explain deterministic cache keys.", role: "user" },
      ],
      model: "gpt-4o",
    };

    // Warm-up
    for (let i = 0; i < 5; i++) {
      await postRequest(mock.url, payloadA);
      await postRequest(gatewayUrl, { ...payloadA, model: `gpt-warmup-${i}` });
    }

    // 1. Direct baseline TTFT
    let directTtftSum = 0;
    for (let i = 0; i < iterations; i++) {
      const res = await postRequest(mock.url, payloadA);
      directTtftSum += res.ttftMs;
    }
    const directTtftAvg = directTtftSum / iterations;

    // 2. Measure Cache Miss TTFT (dynamic unique payload per call)
    let missTtftSum = 0;
    for (let i = 0; i < iterations; i++) {
      const dynamicPayload = { ...payloadA, model: "gpt-4o-miss", nonce: `iter-${i}` };
      const missRes = await postRequest(gatewayUrl, dynamicPayload);
      missTtftSum += missRes.ttftMs;
    }
    const missTtftAvg = missTtftSum / iterations;
    const missOverheadMs = Math.max(0, missTtftAvg - directTtftAvg);

    // 3. Measure Cache Hit TTFT through Gateway
    const seededPayload = { ...payloadA, model: "gpt-4o-cached-hit" };
    await postRequest(gatewayUrl, seededPayload);

    let hitTtftSum = 0;
    let hitTotalSum = 0;
    for (let i = 0; i < iterations; i++) {
      const hitRes = await postRequest(gatewayUrl, seededPayload);
      hitTtftSum += hitRes.ttftMs;
      hitTotalSum += hitRes.totalMs;
    }
    const hitTtftAvg = hitTtftSum / iterations;
    const hitTotalAvg = hitTotalSum / iterations;

    // 4. Verify AST Shuffled Key HIT
    await postRequest(gatewayUrl, payloadA);
    const shuffleRes = await postRequest(gatewayUrl, payloadB);
    const astShuffleHit = shuffleRes.headers["x-cacheproof-status"] === "HIT";
    const astShuffleHitTtftMs = shuffleRes.ttftMs;

    // 5. Verify Telemetry Headers
    const headersVerified =
      shuffleRes.headers["x-cacheproof-status"] === "HIT" &&
      typeof shuffleRes.headers["x-cacheproof-key"] === "string" &&
      typeof shuffleRes.headers["x-cacheproof-overhead-ms"] === "string";

    const extractedHeaders: Record<string, string> = {
      "x-cacheproof-status": String(shuffleRes.headers["x-cacheproof-status"]),
      "x-cacheproof-key": String(shuffleRes.headers["x-cacheproof-key"]),
      "x-cacheproof-overhead-ms": String(shuffleRes.headers["x-cacheproof-overhead-ms"]),
      "x-cacheproof-latency-saved-ms": String(shuffleRes.headers["x-cacheproof-latency-saved-ms"] || "none"),
    };

    return {
      directTtftMs: directTtftAvg,
      missTtftAvgMs: missTtftAvg,
      missOverheadMs,
      hitTtftMs: hitTtftAvg,
      hitTotalMs: hitTotalAvg,
      astShuffleHit,
      astShuffleHitTtftMs,
      headersVerified,
      headers: extractedHeaders,
    };
  } finally {
    clientAgent.destroy();
    await new Promise<void>((r) => mock.server.close(() => r()));
    await new Promise<void>((r) => gateway.close(() => r()));
  }
}

if (require.main === module) {
  runProxyBenchmark(50)
    .then((metrics) => {
      console.log("=== KAI PROXY.TS GATEWAY BENCHMARK RESULTS ===");
      console.log(`Direct Baseline TTFT: ${metrics.directTtftMs.toFixed(3)} ms`);
      console.log(`Cache Miss Avg TTFT:  ${metrics.missTtftAvgMs.toFixed(3)} ms`);
      console.log(`Proxy Overhead:       ${metrics.missOverheadMs.toFixed(3)} ms (Target: <=1.0 ms)`);
      console.log(`Cache Hit TTFT:       ${metrics.hitTtftMs.toFixed(3)} ms (Target: <=2.0 ms)`);
      console.log(`Cache Hit Total RTT:  ${metrics.hitTotalMs.toFixed(3)} ms`);
      console.log(`AST Shuffling HIT:    ${metrics.astShuffleHit ? "PASS (HIT)" : "FAIL"}`);
      console.log(`AST Hit TTFT:         ${metrics.astShuffleHitTtftMs.toFixed(3)} ms`);
      console.log(`Telemetry Headers:    ${metrics.headersVerified ? "PASS" : "FAIL"}`);
      console.log("Headers Sample:", JSON.stringify(metrics.headers, null, 2));
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
