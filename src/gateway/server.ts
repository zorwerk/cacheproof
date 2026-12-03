import http from "node:http";
import https from "node:https";
import crypto from "node:crypto";
import { URL } from "node:url";
import { ProviderUsage, applyHitSavingsHeaders, extractUsage } from "./usage";
import { resolveUpstreamUrl } from "./target-url";

export interface CacheEntry {
  contentType: string;
  statusCode: number;
  headers: Record<string, string>;
  body: Buffer[]; // Chunked SSE or raw body
  tokens: { prompt: number; completion: number };
  usage?: ProviderUsage;
  upstreamMs?: number;
  createdAt: number;
  ttlMs: number;
}

export class MemoryLruCache {
  private capacity: number;
  private cache = new Map<string, CacheEntry>();

  constructor(capacity = 5000) {
    this.capacity = capacity;
  }

  get(key: string): CacheEntry | undefined {
    const entry = this.cache.get(key);
    if (!entry) return undefined;
    if (Date.now() - entry.createdAt > entry.ttlMs) {
      this.cache.delete(key);
      return undefined;
    }
    // Refresh LRU position
    this.cache.delete(key);
    this.cache.set(key, entry);
    return entry;
  }

  set(key: string, entry: CacheEntry): void {
    if (this.cache.has(key)) this.cache.delete(key);
    else if (this.cache.size >= this.capacity) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey) this.cache.delete(oldestKey);
    }
    this.cache.set(key, entry);
  }

  get size(): number {
    return this.cache.size;
  }
}

export function canonicalizeJson(val: unknown): unknown {
  if (val === null || typeof val !== "object") return val;
  if (Array.isArray(val)) return val.map(canonicalizeJson);
  const sorted: Record<string, unknown> = {};
  for (const k of Object.keys(val as Record<string, unknown>).sort()) {
    sorted[k] = canonicalizeJson((val as Record<string, unknown>)[k]);
  }
  return sorted;
}

export function deriveCacheKey(
  provider: "openai" | "anthropic" | "deepseek" | "mock",
  model: string,
  normalizedBody: Record<string, unknown>
): string {
  const { stream, user, ...semanticPayload } = normalizedBody;
  const canonicalString = JSON.stringify(canonicalizeJson(semanticPayload));
  return crypto
    .createHash("sha256")
    .update(`${provider}:${model}:${canonicalString}`)
    .digest("hex");
}

export interface GatewayOptions {
  port: number;
  defaultUpstream: string;
  cache?: MemoryLruCache;
  maxPayloadBytes?: number;
}

export function createGateway(options: GatewayOptions) {
  const cache = options.cache ?? new MemoryLruCache(5000);
  const maxBytes = options.maxPayloadBytes ?? 16 * 1024 * 1024; // 16MB cap (Gate G-02)

  const server = http.createServer((req, res) => {
    const startTime = performance.now();
    if (req.method !== "POST") {
      res.writeHead(405, { "content-type": "text/plain" });
      res.end("Method Not Allowed");
      return;
    }

    let totalBytes = 0;
    const chunks: Buffer[] = [];
    let aborted = false;

    req.on("data", (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        aborted = true;
        req.destroy();
        res.writeHead(413, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Payload exceeds 16MB limit" }));
      } else {
        chunks.push(chunk);
      }
    });

    req.on("end", async () => {
      if (aborted) return;
      const rawBody = Buffer.concat(chunks);
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(rawBody.toString("utf8"));
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Invalid JSON payload" }));
        return;
      }

      // Gate G-03: Deterministic check - strictly temperature === 0
      const isDeterministic = parsed.temperature === 0;
      const model = String(parsed.model || "unknown");
      const provider = (parsed.provider as any) || "mock";
      const normalized = canonicalizeJson(parsed) as Record<string, unknown>;
      const normString = JSON.stringify(normalized);
      const cacheKey = deriveCacheKey(provider, model, normalized);

      // Check Cache
      if (isDeterministic) {
        const cached = cache.get(cacheKey);
        if (cached) {
          const overhead = performance.now() - startTime;
          const hitHeaders: Record<string, string> = {
            ...cached.headers,
            "x-cacheproof-status": "HIT",
            "x-cacheproof-key": cacheKey.slice(0, 16),
            "x-cacheproof-overhead-ms": overhead.toFixed(2),
          };
          applyHitSavingsHeaders(
            hitHeaders,
            cached.usage,
            cached.upstreamMs,
            overhead
          );
          res.writeHead(cached.statusCode, hitHeaders);
          for (const chunk of cached.body) {
            res.write(chunk);
          }
          res.end();
          return;
        }
      }

      // Proxy Pass-through to upstream
      const upstreamUrl = resolveUpstreamUrl(new URL(options.defaultUpstream), req.url);
      const transport = upstreamUrl.protocol === "https:" ? https : http;

      const proxyReq = transport.request(
        upstreamUrl,
        {
          method: "POST",
          headers: {
            ...req.headers,
            host: upstreamUrl.host,
            "content-length": Buffer.byteLength(normString),
          },
        },
        (upstreamRes) => {
          const overhead = performance.now() - startTime;
          const headers: Record<string, string | string[] | undefined> = { ...upstreamRes.headers };
          headers["x-cacheproof-status"] = "MISS";
          headers["x-cacheproof-key"] = cacheKey.slice(0, 16);
          headers["x-cacheproof-overhead-ms"] = overhead.toFixed(2);

          res.writeHead(upstreamRes.statusCode || 200, headers);

          let streamCompleted = false;
          const capturedChunks: Buffer[] = [];

          upstreamRes.on("data", (chunk: Buffer) => {
            res.write(chunk);
            if (isDeterministic) capturedChunks.push(chunk);
          });

          upstreamRes.on("end", () => {
            streamCompleted = true;
            const upstreamMs = performance.now() - startTime;
            res.end();
            if (isDeterministic && upstreamRes.statusCode === 200) {
              const usage = extractUsage(Buffer.concat(capturedChunks));
              cache.set(cacheKey, {
                contentType: String(upstreamRes.headers["content-type"] || "text/event-stream"),
                statusCode: upstreamRes.statusCode || 200,
                headers: {
                  "content-type": String(upstreamRes.headers["content-type"] || "text/event-stream"),
                },
                body: capturedChunks,
                tokens: { prompt: 0, completion: 0 },
                usage: usage ?? undefined,
                upstreamMs,
                createdAt: Date.now(),
                ttlMs: 3600_000,
              });
            }
          });

          // Gate G-01: abort signal & cleanup
          req.on("close", () => {
            if (!streamCompleted) {
              upstreamRes.destroy();
              proxyReq.destroy();
            }
          });
        }
      );

      proxyReq.on("error", (err) => {
        if (!res.headersSent) {
          res.writeHead(502, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "Upstream gateway error", details: err.message }));
        }
      });

      proxyReq.write(normString);
      proxyReq.end();
    });
  });

  return server;
}
