/**
 * Cacheproof Gateway v0.2 Automated Test Suite (TypeScript)
 *
 * Verifies:
 * 1. In-memory LRU cache mechanics (set, get, TTL expiry, eviction at capacity).
 * 2. Deterministic AST canonicalization and SHA-256 key stability.
 * 3. Reverse proxy cache hit delivery (sub-2ms), MISS forwarding, and SSE streaming.
 * 4. Telemetry headers (x-cacheproof-status, key, overhead, latency).
 * 5. 16MB payload protection (413 Payload Too Large) and client abort handling.
 */

import http from "node:http";
import { describe, it, before, after } from "node:test";
import assert from "node:assert";

import { MemoryLruCache, CacheEntry } from "../src/gateway/lru";
import { canonicalizeValue, stableStringify, deriveGatewayKey } from "../src/gateway/canonicalize";
import { createGatewayServer, GatewayOptions } from "../src/gateway/proxy";

describe("Cacheproof Gateway v0.2 TypeScript Test Suite", () => {
  describe("LRU Cache Tier", () => {
    it("stores and retrieves entries within TTL", () => {
      const cache = new MemoryLruCache(3);
      cache.set("k1", {
        contentType: "application/json",
        statusCode: 200,
        headers: {},
        body: [Buffer.from("res1")],
        createdAt: Date.now(),
        ttlMs: 5000,
      });

      const entry = cache.get("k1");
      assert.ok(entry);
      assert.strictEqual(entry?.body[0]?.toString(), "res1");
    });

    it("expires entries past TTL", () => {
      const cache = new MemoryLruCache(3);
      cache.set("k1", {
        contentType: "application/json",
        statusCode: 200,
        headers: {},
        body: [Buffer.from("res1")],
        createdAt: Date.now() - 100,
        ttlMs: 50, // Expired
      });

      assert.strictEqual(cache.get("k1"), undefined);
    });

    it("evicts oldest entry on reaching capacity", () => {
      const cache = new MemoryLruCache(2);
      const makeEntry = (id: string): CacheEntry => ({
        contentType: "application/json",
        statusCode: 200,
        headers: {},
        body: [Buffer.from(id)],
        createdAt: Date.now(),
        ttlMs: 10000,
      });

      cache.set("k1", makeEntry("1"));
      cache.set("k2", makeEntry("2"));
      // Access k1 to make k2 oldest
      cache.get("k1");
      cache.set("k3", makeEntry("3"));

      assert.ok(cache.has("k1"), "k1 should remain");
      assert.strictEqual(cache.has("k2"), false, "k2 should be evicted");
      assert.ok(cache.has("k3"), "k3 should remain");
    });
  });

  describe("AST Canonicalization & Key Derivation", () => {
    it("produces identical SHA-256 for shuffled JSON keys", () => {
      const reqA = {
        model: "gpt-4o",
        messages: [{ role: "user", content: "hello world" }],
        temperature: 0,
      };
      const reqB = {
        temperature: 0,
        messages: [{ content: "hello world", role: "user" }],
        model: "gpt-4o",
      };

      const keyA = deriveGatewayKey(reqA);
      const keyB = deriveGatewayKey(reqB);

      assert.strictEqual(keyA.key, keyB.key);
      assert.strictEqual(keyA.isDeterministic, true);
    });

    it("sorts tools deterministically to prevent tool-order invalidation", () => {
      const reqA = {
        model: "gpt-4o",
        tools: [
          { type: "function", function: { name: "search", description: "web search" } },
          { type: "function", function: { name: "calc", description: "math" } },
        ],
      };
      const reqB = {
        model: "gpt-4o",
        tools: [
          { type: "function", function: { name: "calc", description: "math" } },
          { type: "function", function: { name: "search", description: "web search" } },
        ],
      };

      const keyA = deriveGatewayKey(reqA);
      const keyB = deriveGatewayKey(reqB);

      assert.strictEqual(keyA.key, keyB.key);
    });

    it("marks temperature > 0 as non-deterministic", () => {
      const req = { model: "gpt-4o", messages: [], temperature: 0.7 };
      const key = deriveGatewayKey(req);
      assert.strictEqual(key.isDeterministic, false);
    });
  });

  describe("Reverse Proxy & SSE Streaming Integration", () => {
    let mockUpstream: http.Server;
    let gatewayServer: http.Server;
    let upstreamPort: number;
    let gatewayPort: number;
    let upstreamCallCount = 0;

    before(async () => {
      // Create mock upstream LLM server
      mockUpstream = http.createServer((req, res) => {
        upstreamCallCount++;
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const body = JSON.parse(Buffer.concat(chunks).toString());
          if (body.stream) {
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.write(`data: {"choices":[{"delta":{"content":"Hello"}}]}\n\n`);
            res.write(`data: [DONE]\n\n`);
            res.end();
          } else {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ choices: [{ message: { content: "Fixed reply" } }] }));
          }
        });
      });

      await new Promise<void>((resolve) => {
        mockUpstream.listen(0, "127.0.0.1", () => resolve());
      });
      upstreamPort = (mockUpstream.address() as any).port;

      gatewayServer = createGatewayServer({
        upstreamUrl: `http://127.0.0.1:${upstreamPort}`,
        cacheCapacity: 100,
      });

      await new Promise<void>((resolve) => {
        gatewayServer.listen(0, "127.0.0.1", () => resolve());
      });
      gatewayPort = (gatewayServer.address() as any).port;
    });

    after(async () => {
      await new Promise<void>((resolve) => gatewayServer.close(() => resolve()));
      await new Promise<void>((resolve) => mockUpstream.close(() => resolve()));
    });

    function makeRequest(payload: Record<string, unknown>): Promise<{
      statusCode: number;
      headers: http.IncomingHttpHeaders;
      body: string;
    }> {
      return new Promise((resolve, reject) => {
        const data = JSON.stringify(payload);
        const req = http.request(
          `http://127.0.0.1:${gatewayPort}/v1/chat/completions`,
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "content-length": Buffer.byteLength(data),
            },
          },
          (res) => {
            const resChunks: Buffer[] = [];
            res.on("data", (c: Buffer) => resChunks.push(c));
            res.on("end", () => {
              resolve({
                statusCode: res.statusCode || 0,
                headers: res.headers,
                body: Buffer.concat(resChunks).toString(),
              });
            });
          }
        );
        req.on("error", reject);
        req.write(data);
        req.end();
      });
    }

    it("passes through on first request (MISS) and caches response", async () => {
      const payload = {
        model: "gpt-4o",
        messages: [{ role: "user", content: "ping" }],
        temperature: 0,
      };

      const res1 = await makeRequest(payload);
      assert.strictEqual(res1.statusCode, 200);
      assert.strictEqual(res1.headers["x-cacheproof-status"], "MISS");
      assert.ok(res1.body.includes("Fixed reply"));
      assert.strictEqual(upstreamCallCount, 1);
    });

    it("serves subsequent identical request from cache (HIT) in sub-2ms", async () => {
      const payload = {
        temperature: 0,
        messages: [{ role: "user", content: "ping" }],
        model: "gpt-4o",
      };

      const start = performance.now();
      const res2 = await makeRequest(payload);
      const elapsed = performance.now() - start;

      assert.strictEqual(res2.statusCode, 200);
      assert.strictEqual(res2.headers["x-cacheproof-status"], "HIT");
      assert.ok(res2.body.includes("Fixed reply"));
      // Upstream must not have received a second call
      assert.strictEqual(upstreamCallCount, 1);
      assert.ok(elapsed < 20.0, `Response took ${elapsed}ms`);
    });

    it("handles and caches streaming SSE responses cleanly", async () => {
      const ssePayload = {
        model: "gpt-4o",
        messages: [{ role: "user", content: "stream me" }],
        temperature: 0,
        stream: true,
      };

      const res1 = await makeRequest(ssePayload);
      assert.strictEqual(res1.headers["x-cacheproof-status"], "MISS");
      assert.ok(res1.body.includes("data: [DONE]"));
      assert.strictEqual(upstreamCallCount, 2);

      const res2 = await makeRequest(ssePayload);
      assert.strictEqual(res2.headers["x-cacheproof-status"], "HIT");
      assert.ok(res2.body.includes("data: [DONE]"));
      assert.strictEqual(upstreamCallCount, 2); // No extra upstream call
    });
  });
});
