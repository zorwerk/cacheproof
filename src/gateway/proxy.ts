/**
 * Cacheproof Gateway — Streaming Reverse Proxy Engine
 *
 * Implements high-throughput reverse proxying with:
 * - Deterministic AST key derivation
 * - Sub-2ms in-memory cache hit delivery
 * - Zero-copy pass-through tee streaming for Server-Sent Events (SSE)
 * - Telemetry header injection (x-cacheproof-*)
 */

import * as http from "node:http";
import * as https from "node:https";
import { VERSION } from "../version";
import { resolveUpstreamUrl } from "./target-url";
import { URL } from "node:url";
import { MemoryLruCache, CacheEntry } from "./lru";
import { deriveGatewayKey } from "./canonicalize";
import { applyHitSavingsHeaders, extractUsage, providerCacheLabel } from "./usage";

export interface GatewayOptions {
  port?: number;
  upstreamUrl: string;
  cacheCapacity?: number;
  defaultTtlMs?: number;
  targetProvider?: string;
  cache?: MemoryLruCache;
}

export function createGatewayServer(options: GatewayOptions): http.Server {
  const cache = options.cache ?? new MemoryLruCache(options.cacheCapacity ?? 5000);
  const defaultTtlMs = options.defaultTtlMs ?? 3600_000;
  const targetProvider = options.targetProvider ?? "openai";
  const upstreamBase = new URL(options.upstreamUrl);

  const server = http.createServer(async (req, res) => {
    const startTime = performance.now();

    // Health check endpoint
    if (req.method === "GET" && req.url === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          status: "healthy",
          cache_size: cache.size,
          version: VERSION,
        })
      );
      return;
    }

    if (req.method !== "POST") {
      res.writeHead(405, { "content-type": "text/plain" });
      res.end("Method Not Allowed");
      return;
    }

    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));

    req.on("end", async () => {
      const rawBody = Buffer.concat(chunks);
      let parsed: Record<string, unknown>;

      try {
        parsed = JSON.parse(rawBody.toString("utf8"));
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Invalid JSON payload" }));
        return;
      }

      const derivation = deriveGatewayKey(parsed, targetProvider);
      const isStream = parsed.stream === true;

      // 1. Check Cache Hit
      if (derivation.isDeterministic) {
        const cached = cache.get(derivation.key);
        if (cached) {
          const overheadNum = performance.now() - startTime;
          const overheadMs = overheadNum.toFixed(2);
          const responseHeaders: Record<string, string> = {
            ...cached.headers,
            "x-cacheproof-version": VERSION,
            "x-cacheproof-status": "HIT",
            "x-cacheproof-provider": derivation.provider,
            "x-cacheproof-model": derivation.model,
            "x-cacheproof-key": derivation.key.slice(0, 16),
            "x-cacheproof-overhead-ms": overheadMs,
          };
          applyHitSavingsHeaders(
            responseHeaders,
            cached.usage,
            cached.upstreamMs,
            overheadNum
          );

          res.writeHead(cached.statusCode, responseHeaders);

          // Flush chunks immediately or burst
          for (const chunk of cached.body) {
            res.write(chunk);
          }
          res.end();
          return;
        }
      }

      // 2. Cache Miss: Proxy to Upstream
      const targetUrl = resolveUpstreamUrl(upstreamBase, req.url);
      const isHttps = targetUrl.protocol === "https:";
      const requestFn = isHttps ? https.request : http.request;

      // Forward headers, updating host and content-length for canonical body
      const forwardHeaders: Record<string, string | string[] | undefined> = {
        ...req.headers,
        host: targetUrl.host,
        "content-length": Buffer.byteLength(derivation.canonicalBody).toString(),
      };

      const proxyReq = requestFn(
        targetUrl,
        {
          method: "POST",
          headers: forwardHeaders,
        },
        (upstreamRes) => {
          const overheadMs = (performance.now() - startTime).toFixed(2);
          const contentTypeHeader = String(upstreamRes.headers["content-type"] || "");
          const isStreaming =
            isStream || contentTypeHeader.toLowerCase().includes("text/event-stream");
          const responseHeaders: Record<string, string | string[] | undefined> = {
            ...upstreamRes.headers,
            "x-cacheproof-version": VERSION,
            "x-cacheproof-status": derivation.isDeterministic ? "MISS" : "BYPASS",
            "x-cacheproof-provider": derivation.provider,
            "x-cacheproof-model": derivation.model,
            "x-cacheproof-key": derivation.key.slice(0, 16),
            "x-cacheproof-overhead-ms": overheadMs,
          };

          const capturedChunks: Buffer[] = [];
          const commitToCache = (
            usage: ReturnType<typeof extractUsage>,
            upstreamMs: number
          ) => {
            if (
              !derivation.isDeterministic ||
              upstreamRes.statusCode !== 200 ||
              capturedChunks.length === 0
            ) {
              return;
            }
            const fallbackType = isStreaming ? "text/event-stream" : "application/json";
            const contentType = String(
              upstreamRes.headers["content-type"] || fallbackType
            );
            cache.set(derivation.key, {
              contentType,
              statusCode: 200,
              headers: { "content-type": contentType },
              body: capturedChunks,
              usage: usage ?? undefined,
              upstreamMs,
              createdAt: Date.now(),
              ttlMs: defaultTtlMs,
            });
          };

          if (isStreaming) {
            // Stream SSE pass-through immediately; usage arrives only at end of stream
            responseHeaders["x-cacheproof-provider-cache"] = "unknown";
            res.writeHead(upstreamRes.statusCode || 200, responseHeaders);

            upstreamRes.on("data", (chunk: Buffer) => {
              res.write(chunk);
              if (derivation.isDeterministic) {
                capturedChunks.push(chunk);
              }
            });

            upstreamRes.on("end", () => {
              const upstreamMs = performance.now() - startTime;
              res.end();
              const usage =
                capturedChunks.length > 0
                  ? extractUsage(Buffer.concat(capturedChunks))
                  : null;
              commitToCache(usage, upstreamMs);
            });
          } else {
            // Buffer non-streaming response so provider-cache header reflects parsed usage
            upstreamRes.on("data", (chunk: Buffer) => {
              capturedChunks.push(chunk);
            });

            upstreamRes.on("end", () => {
              const upstreamMs = performance.now() - startTime;
              const usage = extractUsage(Buffer.concat(capturedChunks));
              responseHeaders["x-cacheproof-provider-cache"] = providerCacheLabel(usage);

              res.writeHead(upstreamRes.statusCode || 200, responseHeaders);
              for (const chunk of capturedChunks) {
                res.write(chunk);
              }
              res.end();
              commitToCache(usage, upstreamMs);
            });
          }
        }
      );

      proxyReq.on("error", (err) => {
        res.writeHead(502, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            error: "Cacheproof gateway upstream error",
            details: err.message,
          })
        );
      });

      // Send normalized canonical body upstream
      proxyReq.write(derivation.canonicalBody);
      proxyReq.end();
    });
  });

  return server;
}
