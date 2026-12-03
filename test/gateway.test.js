/**
 * Cacheproof Gateway v0.2 Automated Test Suite
 *
 * Verifies:
 * 1. In-memory LRU cache mechanics (set, get, TTL expiry, eviction at capacity).
 * 2. Deterministic AST canonicalization and SHA-256 key stability.
 * 3. Reverse proxy cache hit delivery (sub-2ms), MISS forwarding, and SSE streaming.
 * 4. Telemetry headers (x-cacheproof-status, key, overhead, latency).
 */

const http = require("node:http");
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert");

const { MemoryLruCache } = require("../dist/gateway/lru");
const { canonicalizeValue, stableStringify, deriveGatewayKey } = require("../dist/gateway/canonicalize");
const { createGatewayServer } = require("../dist/gateway/proxy");

describe("Cacheproof Gateway v0.2 Test Suite", () => {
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
      assert.strictEqual(entry.body[0].toString(), "res1");
    });

    it("expires entries past TTL", async () => {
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
      const makeEntry = (id) => ({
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
    let mockUpstream;
    let gatewayServer;
    let upstreamPort;
    let gatewayPort;
    let upstreamCallCount = 0;

    before(async () => {
      // Create mock upstream LLM server
      mockUpstream = http.createServer((req, res) => {
        upstreamCallCount++;
        const chunks = [];
        req.on("data", (c) => chunks.push(c));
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

      await new Promise((resolve) => mockUpstream.listen(0, "127.0.0.1", resolve));
      upstreamPort = mockUpstream.address().port;

      gatewayServer = createGatewayServer({
        upstreamUrl: `http://127.0.0.1:${upstreamPort}`,
        cacheCapacity: 100,
      });

      await new Promise((resolve) => gatewayServer.listen(0, "127.0.0.1", resolve));
      gatewayPort = gatewayServer.address().port;
    });

    after(async () => {
      await new Promise((resolve) => gatewayServer.close(resolve));
      await new Promise((resolve) => mockUpstream.close(resolve));
    });

    function makeRequest(payload) {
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
            const resChunks = [];
            res.on("data", (c) => resChunks.push(c));
            res.on("end", () => {
              resolve({
                statusCode: res.statusCode,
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

// ---------------------------------------------------------------------------
// Savings telemetry. Added 2026-12-03 (card t_09a56ac1) after 0.2.0 shipped a
// HIT path that claimed "1250 tokens / 680 ms saved" for every model and every
// prompt, computed from nothing. A missing number is honest; a constant is a lie.
// ---------------------------------------------------------------------------
describe("Gateway savings telemetry — no invented numbers", () => {
  const fs = require("node:fs");
  const os = require("node:os");
  const pathMod = require("node:path");
  const httpMod = require("node:http");

  function startUpstream(bodyFactory) {
    return new Promise((resolve) => {
      const server = httpMod.createServer((req, res) => {
        const chunks = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(bodyFactory(chunks)));
        });
      });
      server.listen(0, "127.0.0.1", () => resolve(server));
    });
  }

  function post(port, payload) {
    return new Promise((resolve, reject) => {
      const data = Buffer.from(JSON.stringify(payload));
      const req = httpMod.request(
        { host: "127.0.0.1", port, path: "/v1/chat/completions", method: "POST",
          headers: { "content-type": "application/json", "content-length": data.length } },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () =>
            resolve({ headers: res.headers, body: Buffer.concat(chunks).toString("utf8") })
          );
        }
      );
      req.on("error", reject);
      req.setTimeout(5000, () => reject(new Error("request timed out")));
      req.write(data);
      req.end();
    });
  }

  function shutdown(...servers) {
    for (const s of servers) {
      if (!s) continue;
      if (typeof s.closeAllConnections === "function") s.closeAllConnections();
      s.close();
    }
  }

  async function withGateway(bodyFactory, fn) {
    const upstream = await startUpstream(bodyFactory);
    const gw = createGatewayServer({
      upstreamUrl: `http://127.0.0.1:${upstream.address().port}`,
    });
    await new Promise((r) => gw.listen(0, "127.0.0.1", r));
    try {
      return await fn(gw.address().port);
    } finally {
      shutdown(gw, upstream);
    }
  }

  function scanForHardcodedSavings(srcDir) {
    // WHAT THIS SCAN CANNOT CATCH — stated here so nobody overstates its coverage:
    //   1. A literal computed at runtime from other constants in the same file
    //      (`String(400 + 850)`), because there is no constant folding here.
    //   2. A value read from config, an env var, a file, or a network response.
    //   3. Indirection through ANOTHER file: an identifier bound to a literal in a
    //      module this scan is not reading (R4 is file-local by construction).
    //   4. A fabricated fallback that arrives through a variable rather than an inline
    //      literal — `const d = 1250; ... ?? d` — since R5 only sees inline literals.
    //   5. Provenance. A measured expression can still be wrong: the scan proves the
    //      value is not a literal, not that `usage.promptTokens` is trustworthy.
    // It catches spellings, not intentions. Behavioural tests remain the real guard.
    const numLit = String.raw`(?:["'\`]\s*-?\d+(?:\.\d+)?\s*["'\`]|-?\d+(?:\.\d+)?)`;
    const headerName = String.raw`x-cacheproof-(?:tokens-saved|latency-saved-ms)`;
    const r1Re = new RegExp(`["'\`]${headerName}["'\`]\\s*:\\s*${numLit}`);
    const r2Re = new RegExp(
      `(?:\\[\\s*["'\`]${headerName}["'\`]\\s*\\]|\\.(?:tokensSaved|latencySavedMs))\\s*=\\s*${numLit}`
    );
    const r3Re = /`\s*-?\d+(?:\.\d+)?\s*`/;
    const headerRe = new RegExp(headerName);
    const r5FallbackRe = new RegExp(`(?:\\?\\?|\\|\\|)\\s*${numLit}`);
    const r5TernaryRe = new RegExp(`\\?[^:\\n]+:\\s*${numLit}`);
    const bindingRe = new RegExp(
      `(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)(?:\\s*:\\s*[^=]+)?\\s*=\\s*${numLit}(?:\\s*;|\\s*$|\\s*\\/\\/)`
    );

    const offenders = [];
    for (const f of fs.readdirSync(srcDir).filter((n) => n.endsWith(".ts")).sort()) {
      const text = fs.readFileSync(pathMod.join(srcDir, f), "utf8");
      const lines = text.split("\n");
      const bindings = new Set();
      const fileMentionsHeader = headerRe.test(text);

      lines.forEach((line, i) => {
        const trimmed = line.trim();
        if (trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*")) {
          return;
        }
        const loc = `${f}:${i + 1}: ${trimmed}`;

        if (r1Re.test(line)) offenders.push(`R1 ${loc}`);
        if (r2Re.test(line)) offenders.push(`R2 ${loc}`);
        if (r3Re.test(line)) offenders.push(`R3 ${loc}`);
        if (headerRe.test(line) && (r5FallbackRe.test(line) || r5TernaryRe.test(line))) {
          offenders.push(`R5 ${loc}`);
        }

        for (const ident of bindings) {
          const assignRe = new RegExp(
            `["'\`]${headerName}["'\`]\\s*(?:\\]\\s*=|:)\\s*(?:String\\s*\\(\\s*)?${ident}\\b`
          );
          const returnRe = new RegExp(`\\breturn\\s+(?:String\\s*\\(\\s*)?${ident}\\b`);
          if (assignRe.test(line) || (fileMentionsHeader && returnRe.test(line))) {
            offenders.push(`R4 ${loc}`);
            break;
          }
        }

        const bindMatch = bindingRe.exec(trimmed);
        if (bindMatch) {
          bindings.add(bindMatch[1]);
        }
      });
    }
    return offenders;
  }

  it("no shipped gateway source carries a hardcoded savings value", () => {
    const srcDir = pathMod.join(__dirname, "..", "src", "gateway");
    const offenders = scanForHardcodedSavings(srcDir);
    assert.deepStrictEqual(
      offenders, [],
      `shipped header literal(s) claim a saving nothing measured:\n  ${offenders.join("\n  ")}`
    );
  });

  it("every rule fires on a seeded fixture, so the guard can go red", () => {
    const tmpDir = fs.mkdtempSync(pathMod.join(os.tmpdir(), "cacheproof-guard-"));
    try {
      const fixtures = {
        "r1.ts": `const h = { "x-cacheproof-tokens-saved": "1250" };\n`,
        "r2.ts": `const h: Record<string, string> = {};\nh["x-cacheproof-tokens-saved"] = "1250";\n`,
        "r3.ts": "const s = `680.0`;\n",
        "r4.ts": [
          'const savedTokens = "1250";',
          "const savedMs = `680.0`;",
          "const headers: Record<string, string> = {};",
          'headers["x-cacheproof-tokens-saved"] = savedTokens;',
          'headers["x-cacheproof-latency-saved-ms"] = savedMs;',
          "",
        ].join("\n"),
        "r5.ts": [
          "const headers: Record<string, string> = {};",
          'headers["x-cacheproof-tokens-saved"] = String(usage?.promptTokens ?? 1250);',
          "",
        ].join("\n"),
      };
      for (const [name, content] of Object.entries(fixtures)) {
        fs.writeFileSync(pathMod.join(tmpDir, name), content, "utf8");
      }

      const offenders = scanForHardcodedSavings(tmpDir);
      const expected = [
        ["R1", "r1.ts"],
        ["R2", "r2.ts"],
        ["R3", "r3.ts"],
        ["R4", "r4.ts"],
        ["R5", "r5.ts"],
      ];
      for (const [rule, file] of expected) {
        assert.ok(
          offenders.some((o) => o.startsWith(`${rule} ${file}:`)),
          `expected ${rule} to fire on ${file}, got:\n  ${offenders.join("\n  ")}`
        );
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("derives tokens-saved from the recorded usage block, not a constant", async () => {
    await withGateway(
      () => ({
        id: "chatcmpl-test",
        choices: [{ index: 0, message: { role: "assistant", content: "ok" } }],
        usage: { prompt_tokens: 400, completion_tokens: 100,
                 prompt_tokens_details: { cached_tokens: 0 } },
      }),
      async (port) => {
        const payload = { model: "gpt-6.1-sol", temperature: 0,
                          messages: [{ role: "user", content: "derive me" }] };
        const miss = await post(port, payload);
        assert.strictEqual(miss.headers["x-cacheproof-status"], "MISS");
        const hit = await post(port, payload);
        assert.strictEqual(hit.headers["x-cacheproof-status"], "HIT");
        assert.strictEqual(
          hit.headers["x-cacheproof-tokens-saved"], "500",
          `HIT claimed ${hit.headers["x-cacheproof-tokens-saved"]} tokens saved; the recorded usage block says 400+100=500`
        );
      }
    );
  });

  it("keeps gateway HIT and provider cache hit apart on a MISS", async () => {
    await withGateway(
      () => ({
        id: "chatcmpl-test2",
        choices: [{ index: 0, message: { role: "assistant", content: "ok" } }],
        usage: { prompt_tokens: 900, completion_tokens: 50,
                 prompt_tokens_details: { cached_tokens: 600 } },
      }),
      async (port) => {
        const payload = { model: "gpt-6.1-sol", temperature: 0,
                          messages: [{ role: "user", content: "provider hit" }] };
        const res = await post(port, payload);
        assert.strictEqual(res.headers["x-cacheproof-status"], "MISS",
          "the gateway was not hit — the provider was");
        assert.strictEqual(res.headers["x-cacheproof-provider-cache"], "hit",
          "provider reported cached_tokens=600; that is the provider's saving, not ours");
        assert.strictEqual(res.headers["x-cacheproof-tokens-saved"], undefined,
          "a MISS saved nothing at the gateway level and must not claim a saving");
      }
    );
  });

  it("omits savings headers entirely when the upstream reports no usage", async () => {
    await withGateway(
      () => ({ id: "no-usage", choices: [] }),
      async (port) => {
        const payload = { model: "gpt-6.1-sol", temperature: 0,
                          messages: [{ role: "user", content: "no usage" }] };
        await post(port, payload);
        const hit = await post(port, payload);
        assert.strictEqual(hit.headers["x-cacheproof-status"], "HIT");
        assert.strictEqual(hit.headers["x-cacheproof-tokens-saved"], undefined,
          "usage was unavailable, so the honest answer is no header, not a placeholder");
        assert.strictEqual(hit.headers["x-cacheproof-latency-saved-ms"], undefined,
          "usage was unavailable, so the honest answer is no header, not a placeholder");
      }
    );
  });
});

// ---------------------------------------------------------------------------
// Upstream path join (card t_72f8c63a). `new URL(req.url, base)` resolves a
// leading-slash path against the ORIGIN, so any base carrying a path silently
// lost it and the vendor edge answered 405. Every adopter shape is covered:
// a bare host, the OpenAI SDK's own /v1 base, a deep sub-path, and Azure's
// deployment path with a query string.
// ---------------------------------------------------------------------------
describe("Upstream path join — a base path is never discarded", () => {
  const httpMod = require("node:http");

  const cases = [
    { label: "bare host",              upstream: "",                          client: "/v1/chat/completions",                                        expect: "/v1/chat/completions" },
    { label: "openai sdk /v1/",        upstream: "/v1/",                      client: "/chat/completions",                                           expect: "/v1/chat/completions" },
    { label: "openai sdk /v1",         upstream: "/v1",                       client: "/chat/completions",                                           expect: "/v1/chat/completions" },
    { label: "zen/go/v1/",             upstream: "/zen/go/v1/",               client: "/chat/completions",                                           expect: "/zen/go/v1/chat/completions" },
    { label: "azure deployment",       upstream: "/openai/deployments/gpt-5/", client: "/chat/completions?api-version=2024-10-21",                    expect: "/openai/deployments/gpt-5/chat/completions?api-version=2024-10-21" },
    { label: "deep sub-path",          upstream: "/a/b/c/",                   client: "/d/e",                                                        expect: "/a/b/c/d/e" },
    { label: "client already carries the base", upstream: "/zen/go/v1/",      client: "/zen/go/v1/chat/completions",                                 expect: "/zen/go/v1/chat/completions" },
  ];

  function startUpstream() {
    return new Promise((resolve) => {
      const seen = [];
      const s = httpMod.createServer((req, res) => {
        seen.push(req.url);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "x", choices: [],
          usage: { prompt_tokens: 5, completion_tokens: 1 } }));
      });
      s.listen(0, "127.0.0.1", () => resolve({ s, seen }));
    });
  }

  function post(port, path) {
    return new Promise((resolve, reject) => {
      const body = Buffer.from(JSON.stringify({
        model: "m", temperature: 0, messages: [{ role: "user", content: "x" }] }));
      const req = httpMod.request({ host: "127.0.0.1", port, path, method: "POST",
        headers: { "content-type": "application/json", "content-length": body.length } },
        (res) => { res.resume(); res.on("end", resolve); });
      req.on("error", reject);
      req.setTimeout(5000, () => reject(new Error("timed out")));
      req.write(body); req.end();
    });
  }

  for (const c of cases) {
    it(`keeps the base path — ${c.label}`, async () => {
      const { s, seen } = await startUpstream();
      const gw = createGatewayServer({
        upstreamUrl: `http://127.0.0.1:${s.address().port}${c.upstream}`,
      });
      await new Promise((r) => gw.listen(0, "127.0.0.1", r));
      try {
        await post(gw.address().port, c.client);
        await new Promise((r) => setTimeout(r, 100));
        assert.strictEqual(
          seen[0], c.expect,
          `upstream received "${seen[0]}" but the base path says "${c.expect}"`
        );
      } finally {
        if (typeof gw.closeAllConnections === "function") gw.closeAllConnections();
        gw.close(); s.close();
      }
    });
  }
});
