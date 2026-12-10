/**
 * Cacheproof Gateway v0.2 Automated Test Suite
 *
 * Verifies:
 * 1. In-memory LRU cache mechanics (set, get, TTL expiry, eviction at capacity).
 * 2. Deterministic AST canonicalization and SHA-256 key stability.
 * 3. Reverse proxy cache hit delivery, MISS forwarding, and SSE streaming. The HIT
 *    path's cost is NOT asserted against a clock: it is measured as a ratio against a
 *    MISS taken in the same run (see "a HIT costs a fraction of a MISS"), because an
 *    absolute millisecond budget on a shared host measures the host.
 * 4. Telemetry headers (x-cacheproof-status, key, overhead, latency).
 */

const http = require("node:http");
const os = require("node:os");
const { describe, it, before, after } = require("node:test");
const assert = require("node:assert");

const { MemoryLruCache } = require("../dist/gateway/lru");
const { canonicalizeValue, stableStringify, deriveGatewayKey } = require("../dist/gateway/canonicalize");
const { createGatewayServer } = require("../dist/gateway/proxy");

// ---------------------------------------------------------------------------
// The instrument behind "a HIT costs a fraction of a MISS".
//
// Why a ratio rather than one loopback timing: this test file used to time ONE loopback
// round trip and assert `elapsed < 20`. That is a bare absolute wall-clock number, so on a
// loaded host it fires on a perfectly healthy cache — the suite was telling the truth
// about the machine, not about the cache. A bigger number is the same defect with a
// bigger number, so the claim is relative instead: the same run measures a MISS (the
// work a HIT must skip) and compares the two medians. Relative is not unitless: the ratio
// is still a millisecond ceiling, and the assertion site does that arithmetic (0.4 against
// this fixture's 50 ms is a 33.33 ms ceiling on a HIT) rather than letting a ratio read as
// a way of not having a budget.
//
// Why the mock upstream answers after a fixed delay: a bare loopback HIT/MISS ratio was
// tried first and it is NOT load-proof — every per-request stall is additive, so at load
// ~10 on 4 cores both series inflated toward each other and a healthy cache measured 0.86
// (it must have gone red). Giving the uncached path a fixed 50 ms cost fixes that: the MISS
// pays a charge the HIT must skip, so a few ms of additive host noise perturbs a 50 ms
// comparison by a few percent instead of being the whole measurement. 50 ms is conservative
// — a real LLM upstream answers in hundreds of ms — so the fixture makes the test harder to
// pass than production does, never easier.
//
// Pairs are taken HIT immediately followed by MISS, interleaved on purpose: whatever the
// host does to one sample — a scheduler stall, a GC pause, a CPU quota slice — it is doing
// to its neighbour, so the noise lands on both halves of the comparison.
// ---------------------------------------------------------------------------
const HIT_MISS_ITERATIONS = 25;
/** The uncached path's fixed cost: how long the mock upstream takes to answer. */
const UPSTREAM_DELAY_MS = 50;
/**
 * A HIT must cost at most 40% of a MISS. See the assertion site: a working cache measures
 * 0.02–0.07 and a cache that pays the upstream hop measures ~1.0, so this sits between the
 * two states rather than at the edge of either.
 */
const MAX_HIT_OVER_MISS_RATIO = 0.4;

function medianOf(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function percentileOf(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

/**
 * Runs `iterations` interleaved HIT/MISS pairs on its OWN upstream + gateway, so the
 * samples cannot move the shared counters the streaming test below asserts on. Returns
 * the raw series as well as the medians: a failure message has to quote the numbers it
 * graded, not just the verdict.
 */
async function measureHitAgainstMiss(iterations, upstreamDelayMs) {
  let upstreamCalls = 0;
  const upstream = http.createServer((req, res) => {
    upstreamCalls += 1;
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      // The fixed cost of the uncached path. It is the fixture's, not the host's, which is
      // what makes the ratio below survive a loaded machine.
      setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { content: "Fixed reply" } }] }));
      }, upstreamDelayMs);
    });
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));

  const gateway = createGatewayServer({
    upstreamUrl: `http://127.0.0.1:${upstream.address().port}`,
    cacheCapacity: 100,
  });
  await new Promise((resolve) => gateway.listen(0, "127.0.0.1", resolve));
  const port = gateway.address().port;

  const post = (payload) =>
    new Promise((resolve, reject) => {
      const data = JSON.stringify(payload);
      const req = http.request(
        {
          host: "127.0.0.1",
          port,
          path: "/v1/chat/completions",
          method: "POST",
          headers: { "content-type": "application/json", "content-length": Buffer.byteLength(data) },
        },
        (res) => {
          const chunks = [];
          res.on("data", (chunk) => chunks.push(chunk));
          res.on("end", () =>
            resolve({
              statusCode: res.statusCode,
              status: res.headers["x-cacheproof-status"],
              body: Buffer.concat(chunks).toString(),
            })
          );
        }
      );
      req.on("error", reject);
      req.write(data);
      req.end();
    });

  try {
    const hitPayload = {
      model: "gpt-4o",
      messages: [{ role: "user", content: "warm the cache" }],
      temperature: 0,
    };
    const warm = await post(hitPayload); // populates the entry
    const second = await post(hitPayload); // the steady-state HIT

    const hitSamples = [];
    const missSamples = [];
    const statuses = [`warm:${warm.status}`, `second:${second.status}`];
    for (let i = 0; i < iterations; i += 1) {
      const hitStart = performance.now();
      const hit = await post(hitPayload);
      hitSamples.push(performance.now() - hitStart);

      // A distinct tail keeps this a genuine MISS — the extra upstream hop a HIT must
      // skip. temperature 0 keeps it DETERMINISTIC, so it is MISS and never BYPASS.
      const missStart = performance.now();
      const miss = await post({
        model: "gpt-4o",
        messages: [{ role: "user", content: `miss ${i}` }],
        temperature: 0,
      });
      missSamples.push(performance.now() - missStart);

      statuses.push(`${hit.status},${miss.status}`);
    }

    const hitMedian = medianOf(hitSamples);
    const missMedian = medianOf(missSamples);
    return {
      iterations,
      upstreamDelayMs,
      hitSamples,
      missSamples,
      statuses,
      hitMedian,
      missMedian,
      hitP90: percentileOf(hitSamples, 90),
      missP90: percentileOf(missSamples, 90),
      ratio: hitMedian / missMedian,
      upstreamCalls,
    };
  } finally {
    if (typeof gateway.closeAllConnections === "function") gateway.closeAllConnections();
    if (typeof upstream.closeAllConnections === "function") upstream.closeAllConnections();
    await new Promise((resolve) => gateway.close(resolve));
    await new Promise((resolve) => upstream.close(resolve));
  }
}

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

    it("serves subsequent identical request from cache (HIT) without touching upstream, at a fraction of a MISS's cost", async (t) => {
      const payload = {
        temperature: 0,
        messages: [{ role: "user", content: "ping" }],
        model: "gpt-4o",
      };

      const res2 = await makeRequest(payload);

      assert.strictEqual(res2.statusCode, 200);
      assert.strictEqual(res2.headers["x-cacheproof-status"], "HIT");
      assert.ok(res2.body.includes("Fixed reply"));
      // Upstream must not have received a second call
      assert.strictEqual(upstreamCallCount, 1);

      // WHAT THIS MEASURES — and what it deliberately does not.
      //
      // This test used to time ONE loopback round trip and assert `elapsed < 20`. That is
      // a bare absolute wall-clock budget, so on a loaded host it fires on a perfectly healthy
      // cache: the failure was true about the machine and wrong about the code. Raising 20
      // to 200 would be the same defect with a bigger number, and so would any other figure
      // picked in advance instead of measured beside a baseline in the same run.
      //
      // What is asserted now is RELATIVE, against a baseline measured in this same process,
      // in this same window: 25 HIT samples and 25 MISS samples, alternated one-for-one
      // (HIT then MISS), same client, same loopback stack, same gateway. The verdict is on
      // the medians' ratio —  median(HIT) <= 0.4 * median(MISS)  — where the MISS pays the
      // mock upstream's fixed 50 ms and the HIT must not pay it at all. Medians, not means
      // and not max: one stalled request in 25 must not be the verdict, and one lucky
      // request must not be either.
      //
      // WHAT THE RATIO IS EQUIVALENT TO IN MILLISECONDS. The MISS pays this fixture's fixed
      // 50 ms hop and the HIT must skip it, so write the HIT's cost as H and let the MISS
      // cost H + 50 — true when the hop is the only difference between the two paths. Then
      //
      //     median(HIT) <= 0.4 * median(MISS)   becomes   H <= 0.4 * (H + 50)
      //
      // i.e. 0.6 H <= 20, i.e. H <= 33.33 ms. So this is not a ratio instead of a millisecond
      // budget: it IS an absolute ceiling on a HIT, written as 0.4 of the run's own MISS.
      // Iris measured both sides of that line by adding a uniform delay to every request:
      // +30 ms on both paths still passes at 0.38, +45 ms fails at 0.47, and the crossover is
      // the 33.33 ms the algebra gives — HIT 33.33 against MISS 83.33, which is 0.4 again.
      // The ceiling is not one fixed number, it tracks the MISS: at the fixture's floor
      // (MISS ~50, HIT ~1) 0.4 of it is only 20 ms — the same number the old `elapsed < 20`
      // asserted — and where the MISS stretches under load the ceiling moves up with it (one
      // run on this host: HIT 1.58 ms, MISS 76.98 ms, ratio 0.02, so ceiling 30.79 ms).
      //
      // THE 50 ms IS A setTimeout SLEEP inside the mock upstream, on 127.0.0.1 — not a real
      // network hop, and not a measurement of the host. It is the right shape anyway, because
      // the graded quantity is exactly the cost a HIT must skip: a fixed, hop-sized charge
      // added to the MISS path and to nothing else. That is what makes the comparison survive
      // load — measured with this fixture on this host: 0.02 idle, 0.07–0.08 with 4 busy
      // cores (load1 14–22), 0.01 with the process's own core starved to load1 ~21, the same
      // starvation that killed the old assertion at "Response took 93.05ms" while the cache
      // was answering HIT. Host noise is additive and a few ms wide, so it perturbs a 50 ms
      // comparison by a few percent instead of being the whole measurement.
      //
      // WHY A BROKEN CACHE STILL GOES RED: a cache that bypasses, or that does the upstream
      // work before serving what it already has, makes the HIT series pay the same 50 ms the
      // MISS pays — the ratio lands at ~1.0 and this fails. That is the mutant on record in
      // the card. 0.4 is not a budget chosen to stop a red: it is the midpoint between a
      // working cache (<=0.07 measured) and a broken one (~1.0), with room on both sides.
      //
      // WHAT IT DOES NOT COVER, stated without flattering the test. A uniform slowdown of
      // process and fixture together: the ratio compares two series from one host in one
      // window, so if everything gets slower by the same factor the medians move together and
      // a HIT that is proportionally no worse than a MISS still passes. Nor does it name an
      // absolute target: 33.33 ms is what the approved 0.4 and this fixture's 50 ms arithmetic
      // to, not a figure anyone chose, and an SLO would have to be named and asserted on its
      // own. There is no p99 or tail target and no throughput claim. What it says is one
      // thing: a HIT does not pay for the upstream's answer.
      const measurement = await measureHitAgainstMiss(HIT_MISS_ITERATIONS, UPSTREAM_DELAY_MS);

      assert.strictEqual(measurement.statuses[0], "warm:MISS", "the first request must populate the cache (MISS)");
      assert.strictEqual(measurement.statuses[1], "second:HIT", "the second identical request must be served from cache (HIT)");
      const notPairs = measurement.statuses.slice(2).filter((pair) => pair !== "HIT,MISS");
      assert.deepStrictEqual(
        notPairs,
        [],
        `the ratio is only meaningful if every pair was one HIT then one MISS; ${notPairs.length} were not: ${notPairs.slice(0, 3).join(" ")}`
      );
      assert.strictEqual(
        measurement.upstreamCalls,
        measurement.iterations + 1,
        "the HIT samples must not reach upstream — only the warm-up and the MISS samples should"
      );

      const detail =
        `${measurement.iterations} interleaved pairs, mock upstream answering after ${measurement.upstreamDelayMs} ms · ` +
        `median HIT ${measurement.hitMedian.toFixed(2)} ms vs median MISS ${measurement.missMedian.toFixed(2)} ms · ` +
        `ratio ${measurement.ratio.toFixed(2)} (max ${MAX_HIT_OVER_MISS_RATIO}) · ` +
        `p90 HIT ${measurement.hitP90.toFixed(2)} / MISS ${measurement.missP90.toFixed(2)} ms · ` +
        `load1 ${os.loadavg()[0].toFixed(2)}\n` +
        `  hit samples: ${measurement.hitSamples.map((v) => v.toFixed(2)).join(" ")}\n` +
        `  miss samples: ${measurement.missSamples.map((v) => v.toFixed(2)).join(" ")}`;
      // Printed on the green path too: a passing measurement that prints its own numbers can
      // be compared across runs, and a reader never has to take the pass on trust.
      t.diagnostic(detail);
      assert.ok(
        Number.isFinite(measurement.ratio) && measurement.ratio <= MAX_HIT_OVER_MISS_RATIO,
        detail
      );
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
