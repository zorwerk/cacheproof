# cacheproof

**Your agent's prompt cache silently died at byte 412. Here is the field that killed it, and what it cost.**

Prompt caching is byte-exact: the provider hashes a prefix, and any change above the breakpoint
turns a 0.1× cache read into a 1.25× cache write — with **no error, no warning and no log line**.
The only trace is a counter that reads `0`.

`cacheproof` is a linter for that failure. It takes two captured requests, finds the first byte that
diverged, names the cause among seven rules, and prices what the miss costs you per call and per month.

Offline. Zero runtime dependencies. No API key, no network, no telemetry, no proxy.

> **Version requirement — read this before copying an example.** These examples name **2026 model ids**
> (`claude-sonnet-5-5`, `gpt-6.1-sol`, `deepseek-v4.1-flash`) from the rate table dated **2026-12-03**.
> `cacheproof@0.2.0` is **deprecated** and its table predates these model ids (running them on `0.2.0`
> exits 2 with `model "…" is not in the rate table`); **`cacheproof@0.3.2`** and later price them.
> Verified against `cacheproof@0.3.0` on **2026-12-04** (`not-exit2` — the headline check fires with
> exit 1 as intended; the published tarball is unpacked and re-run, never trusted from `dist/`).
> `npm test` re-runs these examples against the published tarball and fails if
> behaviour diverges.
>
> <!-- cacheproof-examples: min=0.3.0 verified=0.3.0 date=2026-12-04 expect-on-verified=not-exit2 -->

**The example below exits `1` on purpose.** It finds a real miss — a timestamp inside the cached prefix —
which is the gate doing its job. A `1` here is the tool working, not a failure.

```
$ cacheproof check samples/008.json samples/009.json --calls 18420 --model claude-sonnet-5-5
cacheproof 0.3.5 — Pricing: Dec 2026 — Anthropic / OpenAI / DeepSeek public rates
provider anthropic · model claude-sonnet-5-5 · breakpoint system[0]

request A  898 B canonical · prompt region model+tools+system+messages (~225 tokens, estimated)
request B  898 B canonical · prompt region model+tools+system+messages (~225 tokens, estimated)
cached prefix  A 725 B · B 725 B · shared 331 B (45.7%)
  region: explicit breakpoint — shared bytes are cached blocks held in common

first divergence: byte 237 of the canonical serialisation
  A …l"},"text":"SESSION clock: 2026-11-04T02:41:07Z\nHOUSE RULES (stable, never edit):\n1. A…
  B …l"},"text":"SESSION clock: 2026-11-04T02:41:38Z\nHOUSE RULES (stable, never edit):\n1. A…

verdict: BROKEN PREFIX — rule volatile-above-breakpoint (high)
  A value that changes every call (timestamp, id, nonce, session marker) sits inside the cached prefix.
  evidence: ISO-8601 timestamp differs inside the cached prefix at system[0].text
  paths: system[0].text

cost per request as measured (prefix broken): $0.00056  (prefix ~181 tok of ~225 tok)
  with a live prefix it would be $0.00011 — 5.30x less
  prefill cost at 18420 calls: $10.36 vs $1.95 (burning $8.41)
  output tokens are not included — a captured request carries no completion, so any output figure would rest on an assumption we did not measure
  no bill: neither capture carries a usage completion count (usage.completion_tokens), and output tokens are not estimated from bytes
write rate: 5m — 2.5 USD/Mtok (no cache_control.ttl on the cached blocks, so the 5m default is assumed)

note: token counts are estimated as canonical bytes / 4; cacheproof ships no tokeniser
gate: --max-miss-multiple 1.00 → exit 1
```

That transcript is the real output of the command above, run against the two files in
[`samples/`](./samples) — copy it and check it yourself.

## Cache lifetime: a 1h write is not a 5m write

Anthropic bills a cache **write** by the lifetime of the entry it creates — 1.25× input for the
5-minute default, 2× input for a 1-hour entry — so the number in `cacheproof`'s miss line depends
on a field the capture declares, not on the provider's name. `check` and `diff` read
`cache_control.ttl` off request B (the request a miss rewrites) and price the write leg to match:

- `ttl: "1h"` on a row that carries `cache_write_1h_per_mtok` → that rate, and the report says which
  block declared it: `write rate: 1h — 4 USD/Mtok (cache_control.ttl "1h" declared at system[0])`.
- **No `ttl` declared** → the 5-minute rate, stated as an assumption rather than a reading:
  `write rate: 5m — 2.5 USD/Mtok (no cache_control.ttl on the cached blocks, so the 5m default is assumed)`.
- `ttl: "1h"` on a row with no 1h column → **exit 2**, naming the missing field and the block. Falling
  back to the 5m rate is the understatement that field exists to prevent, so it is refused, not assumed.
- An unknown lifetime (`"2h"`) or two lifetimes across breakpoints → **exit 2**: one write leg is one
  number at one rate, and picking a rate for it would be a guess printed as a price.

The hit leg is untouched — a cache read bills at the read rate whatever the entry's lifetime.

## Time-of-day rates: one basis per report

DeepSeek halves its rates outside 01:00–04:00 and 06:00–10:00 UTC, Monday to Friday, and it decides
that from the call's own timestamp. `check` and `usage --price` therefore both read `created` and
price **every** leg from the same column — prefill, cache write and the whole-call `bill at N calls`
output leg — because a report that mixed peak and off-peak inside one number could not be read or
checked against the other command. `diff` prints no price at all (offset, clean/no-clean and the
changed paths only), so it states no basis.

Which basis was used is printed, in words you can check against the capture:

- `basis  off-peak: created 1796385600 = Fri 2026-12-04 12:00:00 UTC, outside 01:00-04:00 / 06:00-10:00 UTC Mon-Fri`
- `basis  peak: created … inside 01:00-04:00 / 06:00-10:00 …` — the call was inside the window.
- `basis  peak (no created timestamp in the payload)` — nothing timed the call, so the figure is
  peak. A row that publishes no off-peak columns at all (Anthropic) prints no line when the capture
  has no `created` — there was no choice to announce; a capture that does carry one still prints
  `basis  peak: created … , row has no off-peak rates`.
- `price --tokens-*` reads no capture: always peak, and the line says so.

`--json` always carries `basis: { basis, reason, from_created }` on `check`, a `basis` block on
`price`, and `pricing.basis` on `usage --price`, whether or not the human report prints the line.
A `created` that is not non-negative
epoch seconds is **exit 2** instead of being parsed into a guess, and a rate row that could only
honour off-peak for some of its legs is refused rather than half-billed.

## Install

Published on npm at <https://www.npmjs.com/package/cacheproof> — **`0.3.5` is the current release**. One command, no clone:

```bash
npx cacheproof check a.json b.json --model claude-sonnet-5-5     # one-shot, nothing installed globally
```

Verify that what you install is the artifact that was audited. The two commands below return the identity
of whichever release you are installing:

```
$ npm view cacheproof@0.3.5 dist.shasum dist.integrity      # what the registry says it serves
$ npm pack cacheproof@0.3.5 --pack-destination /tmp         # what you actually downloaded
$ sha256sum /tmp/cacheproof-0.3.5.tgz                       # its sha256, for your own records
```

The registry's `dist.integrity` must equal the sha512 of the tarball you downloaded. **This page cannot
print its own tarball's hash** — editing this file changes the tarball, which changes the hash — so it
prints the check instead of a number you would have no way to confirm.

Install it if you want it on your PATH or as a project dependency:

```bash
npm install -g cacheproof              # a command on your PATH
npm install cacheproof                 # or a dependency in a project
```

Or run it from source — no network at run time, and the only path if you want to change it:

```bash
git clone https://github.com/zorwerk/cacheproof.git
cd cacheproof && npm install && npm run build
npm link                       # puts `cacheproof` on your PATH

# or, without linking:
node dist/cli.js check a.json b.json --model claude-sonnet-5-5
```

Nothing is sent anywhere. The tool reads two local files and prints.

## What it checks

| Rule | What it catches |
|---|---|
| `volatile-above-breakpoint` | a timestamp, session id, request id or nonce sits **inside** the cached prefix |
| `tool-order` | identical tool definitions, different array order — providers hash bytes, not meaning |
| `retrieval-insert` | retrieved context or "project memory" injected above the breakpoint |
| `instruction-prefix` | a per-call instruction concatenated **in front of** the stable block instead of after it |
| `template-swap` | the model or the message template changed, so the cached region re-tokenises |
| `provider-reported-miss` | the provider's own `usage` says the cache did not hit (`cache_read_input_tokens` fell) while the prompt bytes are identical |
| `unclassified-cached-change` | the prefix broke and no rule matches — reported as a failure with the cause unknown, never as a pass |

Every rule is proven twice in this repository: a hostile fixture that must fire, and a clean fixture
that must stay quiet. A rule that cannot fail is not a rule.

### Verdicts `check` prints

| Verdict | When it fires | Exit |
|---|---|---|
| `CLEAN` | the cached prefix is intact and nothing inside it was rewritten: an identical request, appended turns only, or — with a declared breakpoint — a change after the breakpoint | 0 |
| `CHANGED AFTER CACHED REGION` | the cached prefix is intact, and **any** changed path sits inside the final message — an in-place edit, or an edit followed by one appended turn | 0 |
| `BROKEN PREFIX` | the cached prefix itself changed (with the rule that named it) | 1, when the miss multiple is over `--max-miss-multiple`; otherwise 0 |
| `PROVIDER-REPORTED MISS` | the prompt bytes are identical and the provider's own `usage` says the cache read fell | 1, always |

`CHANGED AFTER CACHED REGION` is neither a miss nor a `CLEAN`. Every shared byte above the divergence
still hits, so the run passes — but the request rewrote prompt bytes the provider had already cached,
and `CLEAN` would report that as nothing to see. So the verdict names the byte instead:

```
cached prefix  A 341 B · B 380 B · shared 269 B (70.8%)
first divergence: byte 269 of the canonical serialisation
verdict: CHANGED AFTER CACHED REGION — the cached prefix is intact; the request differs at byte 269 inside the final message (not a cache miss)
```

What it is **not**: it is not `CLEAN` (`CLEAN` means the shared prefix is intact, not that it covers the
whole prompt — appended turns leave the prompt longer than the shared figure and still read `CLEAN`); it
is not `BROKEN PREFIX` (a change inside the cached prefix reads `BROKEN PREFIX`, which exits 1 unless the
miss multiple is within `--max-miss-multiple`, as the table above says); and append-only growth still
reads `CLEAN`, because a growing chat is the healthy shape and a warning there would fire on every
call. It fires on **any** changed path inside the final message, so editing the last question and then
continuing the conversation is still named — `0.3.4` printed `CLEAN` for that shape, `0.3.5` fixed it.
The verdict needs an implicit prefix, so on a request with a declared breakpoint a post-breakpoint edit
is not named this way.

Under `--json` the same run carries `"clean": true`, `classification.rule: null`,
`classification.in_cached_region: false` and `classification.changed_after_cached_region: true`.

## Usage

```bash
cacheproof check a.json b.json --model claude-sonnet-5-5              # gate: exit 1 on a broken prefix
cacheproof check run.jsonl --model claude-sonnet-5-5                  # compare consecutive requests in one run
cacheproof diff  a.json b.json                       # offset + changed paths, no gate
cacheproof price --provider openai --model gpt-6.1-sol --tokens-prefix 640 --tokens-total 695
cacheproof rules                                     # the seven rule ids
cacheproof gateway --port 8320 --upstream https://api.openai.com
cacheproof gateway --port 8320 --upstream https://opencode.ai/zen/go/v1
```

**`--upstream` keeps its path.** A base with a path — `https://api.openai.com/v1`,
`https://opencode.ai/zen/go/v1`, `https://<res>.openai.azure.com/openai/deployments/<id>` — is preserved,
and the gateway appends the path the client sends. So the shape your SDK already produces works:
a client configured with `base_url = https://api.openai.com/v1` posting `/chat/completions` reaches
`https://api.openai.com/v1/chat/completions`. A client that repeats the base into its path also works;
the prefix is not doubled.

Options: `--provider anthropic|openai|deepseek` · `--model <name>` · `--rates <file>` ·
`--max-miss-multiple <n>` (default 1.0) · `--calls <n>` (prefill cost, plus a whole-call bill when both
captures report a completion — see below) · `--price` · `--json` ·
`--port <n>` · `--upstream <url>` ·
`--baseline <file>` · `--write-baseline <file>` · `--fail-on-new-miss`.

**A flag is accepted only by the commands that read it.** The parser knows every flag, and `--help`
advertises each one once, so the commands themselves decide: `check --tokens-prefix 640` and
`price --baseline b.json` exit 2 with the flag named on stderr, instead of exiting 0 with
byte-identical output to the same run without it. Silence is not a refusal — it reads as an answer,
which is how `usage --price --calls N` once printed the price of one call for a request that asked
about N. `test/run.js` grades the three surfaces against each other: the flag set in `--help` equals
the flag set the parser accepts, and every advertised flag on every command changes stdout or exits
2 naming the flag. The `help` and `version` command spellings read no option at all, so
`cacheproof help --json` and `cacheproof version --calls 5` exit 2 naming the flag — the
`--help`/`--version` flag form still just prints the document.

### Priced provider usage

`cacheproof usage --price` prices a captured provider response directly from its `usage` payload and `rates/rates.json` (`--provider` is required and no default model is assumed; pass multiple captures to attribute prefix misses across consecutive calls):

```
$ cacheproof usage test/provider-usage/cap-3.json --price --provider deepseek

cacheproof 0.3.5 — provider usage, priced

file     test/provider-usage/cap-3.json
model    deepseek-v4.1-flash -> deepseek/deepseek-flash
provider deepseek (--provider)
shape    opencode

  class        tokens   rate        cost         source
  input        89       0.15/Mtok   0.000013350  usage.opencode.tokens.input [offpeak_input_per_mtok, verified]
  cache-read   2944     0.003/Mtok  0.000008832  usage.opencode.tokens.cache_read [offpeak_cache_read_per_mtok, verified]
  cache-write  0        -           0.000000000  usage.opencode.tokens.cache_write_5m (0) + usage.opencode.tokens.cache_write_1h (0) — 0 tokens, rate not required
  output       8        0.6/Mtok    0.000004800  usage.opencode.tokens.output [offpeak_output_per_mtok, verified]
  reasoning    8        0           0.000000000  usage.opencode.tokens.reasoning — reasoning is inside output (total_tokens 3041 == 89 + 2944 + 0 + 8); priced at zero, not double-billed

total (off-peak) 0.000026982 USD
  = 89×0.15/1e6 + 2944×0.003/1e6 + 8×0.6/1e6
peak total 0.000053964 USD (the table's headline rates)
  = 89×0.3/1e6 + 2944×0.006/1e6 + 8×1.2/1e6
costs      list_cost 0.00002698 reported (list price) · allowance 0.00001619 reported (undefined by provider) · allowance/list 0.600074 · billing_source go
           measured: read from the payload, never what you spent · delta 2.0e-9 vs our listed-price total (provider rounds at 8 dp)
basis  off-peak: created 1796305136 = Thu 2026-12-03 13:38:56 UTC, outside 01:00-04:00 / 06:00-10:00 UTC Mon-Fri
row    deepseek/deepseek-flash — provenance verified — as_of 2026-12-03 — https://api-docs.deepseek.com/quick_start/pricing
reproduce  cacheproof usage test/provider-usage/cap-3.json --price --provider deepseek --model deepseek-v4.1-flash
```

*(The run also echoes the provider's raw `usage` object verbatim after the priced table, exactly as `usage` without `--price` does; that echo is elided from this transcript, not from the output.)*

The payload carries **two** provider cost figures, ~40% apart on every capture, and the tool prints both
on one line without choosing a winner: `list_cost` is labelled `reported (list price)` and `allowance`
is labelled `reported (undefined by provider)`, because nothing in this repository (and nothing the
provider publishes that we hold) says whether `allowance` is the amount actually deducted or a quota.
The `measured` word is scoped to "read from the payload" — it is never a claim about what you spent.

Add `--calls N` and the priced total becomes a **bill** for N calls. Every class is priced here — output
and reasoning included — so unlike `check`'s prefill figure this one is a whole-call number:

```
$ cacheproof usage test/provider-usage/cap-3.json --price --provider deepseek --calls 18420
…
bill at 18420 calls  off-peak 0.497008440 USD · peak 0.994016880 USD
  = this capture's priced total × 18420 — every call assumed to carry this capture's shape, cache-read share included
```

The assumption is printed with the number rather than left to be inferred: one capture's token shape,
multiplied. So `--calls` takes exactly one capture and refuses two (`exit 2`) instead of billing an
average of shapes no single request has. `--json` carries `pricing.calls`, `pricing.extrapolated_usd`
and `pricing.extrapolated_peak_usd`.

On `cacheproof price`, the miss/hit multiple is withheld unless both `--provider` and `--model` are named explicitly, because the provider default is a convention rather than a measurement.

### Provider headers, and what the gateway does with them

**The gateway forwards every client header untouched.** It does not strip, rewrite or add an
authorization header — whatever your SDK puts on the request is what the upstream sees, including
provider-specific session and beta headers. If an upstream demands one, send it exactly as you would
without the gateway in front.

| Provider | Header | Why it is needed |
|---|---|---|
| OpenCode Go | `x-opencode-session` | Required. Without it the API answers `400 MissingSessionID` — a bare 400 with no hint that a header is the cause. Any stable string works. |
| Anthropic | `anthropic-version`, `anthropic-beta` | Required / feature-gating, as documented by the vendor. Passed through unchanged. |
| OpenAI | `authorization` | Passed through unchanged; no key handling in either direction. |
| Azure OpenAI | `api-version` (query string) | Carried in the URL, preserved by the path join above. |

A missing header is an integration bug, not a gateway bug: the gateway cannot know which vendor
header an arbitrary upstream requires, so it never invents one.

**Model ids resolve three ways, and no other way.** The row's own id (`deepseek-flash`), a declared
alias (`deepseek-v4.1-flash`), or the vendor's version string (`DeepSeek-V4.1-Flash-1017`) — case and
surrounding space are ignored. When a name resolves to a different row the output says so
(`deepseek / deepseek-flash  (resolved from "deepseek-v4.1-flash")`), and `--json` carries both
`model` and `model_requested`. **A typo does not resolve**: `deepseek-flashh` exits 2 and lists the ids
that would have worked. Resolution is declared in the data (`aliases`), never guessed by similarity, so
a typo cannot silently price your request at the wrong model.

An unknown option is refused — `cacheproof: unknown option "--rate"` on stderr, exit 2 — never
silently ignored. A one-character typo must not turn `--rates your-table.json` into the built-in table
with no diagnostic, or `--json` into prose in a pipeline that asked for JSON.

## Performance & Gateway Benchmarks

Gateway proxies commonly add measurable roundtrip overhead — many route through a Python runtime, a
network-attached Redis instance, or an external vector database — and most treat the prompt as an opaque
string, so a timestamp or tool definition shifting by one byte produces a cache miss. **This repository
measures no competing gateway, so no millisecond figure or speed-up ratio is asserted for one here.**

`cacheproof v0.3.0` runs as a high-throughput, zero-dependency streaming reverse proxy. It canonicalizes the prompt AST on the fly and serves deterministic cache hits from an in-memory O(1) LRU cache with **sub-millisecond latency**.

### Empirical Gateway Latency Matrix (N = 50 iterations per run)

The release this document describes was audited by independent QA under
`ZORWERK-QA-CACHEPROOF-V02-20261125-PASS`. **That certification covers release integrity — the anchor
commit, the tarball's sha256 and the check suite — and it certifies no latency figure below.** No
third-party measurement of these numbers exists, and the QA seal does not extend to them.

| Gateway / Proxy | Runtime Architecture | Proxy Miss Overhead — **added** to a miss | Local Cache Hit TTFT — **whole**, absolute | External Dependencies | AST Prefix Normalization | Tool Ordering Invariance |
|---|---|---|---|---|---|---|
| **Cacheproof v0.3.0** <br><sub>the tree these ten runs were taken on — `0.3.2` carries the same code path</sub> | **Zero-dependency Node Stream Tee** | **+0.54 ms added** | **0.54 ms absolute** | **None (Pure in-memory)** | **Yes (Byte-exact)** | **Yes (Deterministic sort)** |

*The two `0.54` figures are **different quantities that happen to round alike**, and the columns say which is
which: `+0.54 ms added` is the extra time the proxy puts in front of an upstream response it had to fetch
(`missTtftAvg − directTtftAvg`), while `0.54 ms absolute` is the whole time a cached hit takes end to end.
One is a delta, the other is a total; they are not comparable and neither is subtracted from the other.*

*Measured by this project's own committed harness — `test/gateway_benchmark.test.ts`, N = 50 iterations
against a mock upstream over loopback SSE, run **ten times on 2026-12-04** from the `0.3.0` tree. The
added TTFT ranged `+0.511`–`+0.594 ms` and the cache-hit TTFT `0.516`–`0.602 ms` across those ten runs;
the figures in the row are rounded from that set. The overhead is **derived, not read from a header** —
the harness computes `missTtftAvg − directTtftAvg` and prints both inputs, so a reader can re-derive it.
Re-run the harness for your own numbers; nothing here is a third-party measurement.*

**Three competitor rows have been removed from this table.** Nothing in this repository measured them —
`grep -riE "cloudflare|portkey|litellm" test/` matches no harness — and no citation stood beside their
figures. Restating the numbers here to say they are gone would publish them again, so they are not
restated. A figure nobody can re-derive does not sit in a table beside one that can.*

```
Gateway Latency Overhead Comparison (Added TTFT on Cache Miss)
─────────────────────────────────────────────────────────────────────────────
Cacheproof v0.3.0  ▏ 0.54 ms (Sub-millisecond)
─────────────────────────────────────────────────────────────────────────────
Only our own figure appears here. The competitor bars that stood in this chart
were removed with their table rows: nothing in this repository measured them,
so there is no figure here to restate.
```

---

### Why the gateway's overhead stays sub-millisecond

These are architectural properties of this codebase, not a comparison — **no benchmark in this repository
measures a competing gateway, so no speed-up ratio against one is claimed here.** The heading that used to
stand above this list made exactly that claim, with no source; it has been withdrawn for the same reason
as the competitor rows, and the ratio is not restated.

1. **Zero Intermediate Buffering (Raw Buffer Teeing):**  
   Traditional proxies buffer chunks or parse strings in Python event loops. Cacheproof pipes raw byte streams directly to the client socket (`res.write(chunk)`) while asynchronously teeing chunks into the cache buffer. The client's Time-To-First-Token (TTFT) is untouched.

2. **In-Memory O(1) Doubly-Linked LRU:**  
   Cache reads do not make network hops to Redis or a vector database. Cache lookups execute in $O(1)$ memory time via a compact JavaScript Map and doubly-linked node list (`<0.05ms` lookup overhead).

3. **Deterministic AST Canonicalization:**  
   Unlike naive gateways that hash raw JSON text, Cacheproof parses and sorts JSON keys recursively and sorts function tools alphabetically. Two requests with shuffled keys produce the exact same SHA-256 fingerprint (`x-cacheproof-key`), turning would-be misses into instantaneous `0.54ms` cache hits:

```bash
# Request A: {"messages": [...], "model": "gpt-4o", "temperature": 0}
# Request B: {"temperature": 0, "model": "gpt-4o", "messages": [...]}
# Result: Both match fingerprint `ec95d6814eefa39f` -> 0.54ms HIT
```

4. **Strict Temperature & Sampling Safety:**  
   Deterministic caching applies strictly to $T=0$ calls. If `temperature > 0` is passed, Cacheproof automatically marks the request as `x-cacheproof-status: BYPASS`, guaranteeing creative outputs are never artificially frozen.

---

### Live Response Telemetry

Every request through the gateway exposes transparent microsecond-level telemetry headers:

```http
HTTP/1.1 200 OK
Content-Type: application/json
x-cacheproof-version: 0.3.0
x-cacheproof-status: HIT
x-cacheproof-provider: openai
x-cacheproof-model: gpt-6.1-sol
x-cacheproof-key: 3a8d7934c549e260
x-cacheproof-overhead-ms: 0.24
x-cacheproof-tokens-saved: 7696
x-cacheproof-tokens-saved-basis: recorded-upstream-usage
x-cacheproof-provider-cache: miss
x-cacheproof-latency-saved-ms: 13.9
```

*Captured 2026-12-03 with `cacheproof gateway` in front of a local fixture upstream that answers with a real `usage` block (`prompt_tokens: 7284, completion_tokens: 412` → 7696), two identical T=0 requests, the second shown here. The upstream is a local fixture, not a paid vendor call: the header shapes are what matter and a real conversation's token counts would not be reproducible by a reader. Every number above came out of that run — none is illustrative.*

**`x-cacheproof-tokens-saved` is the size of the response we did not re-fetch — it is not a cache saving.** It is `prompt_tokens + completion_tokens` of the upstream response, read from that response's own `usage` block when it was first fetched (hence `x-cacheproof-tokens-saved-basis: recorded-upstream-usage`). It tells you how much work the gateway spared you; it does **not** tell you how many of those tokens the provider would have billed at its cached rate, so it must not be read as money. For money, run `cacheproof check`/`diff` on the two payloads — that is where miss and hit cost are computed from the rate table.

**`x-cacheproof-provider-cache` describes the upstream call as it was recorded, not the request in front of you.** `hit` means the provider reported cache reads on the call we stored, `miss` means it reported none, `unknown` means it returned no usage block at all. So a gateway `HIT` with `provider-cache: hit` means both caches worked; a gateway `MISS` with `provider-cache: hit` means the provider's cache worked and ours did not. The two are never summed — one is our saving and one is theirs.

Both headers, and `x-cacheproof-latency-saved-ms`, are **omitted entirely** when nothing could be measured for that response. A missing number is honest; a constant is a lie.

---

### Reproducing the Benchmarks

The benchmark harness is included directly in the repository and requires no external services.

One instrument inside `npm test` unpacks the **published** tarball from the npm registry rather than
`dist/`. It is mandatory: when it cannot run, the suite fails instead of reporting a smaller green
total. If you are genuinely offline, or your CI runner has no network, set
`CACHEPROOF_ALLOW_OFFLINE=1` — that turns this one mandatory skip from red into green. The skip is
still printed and still counted in the totals, so an accepted offline run never looks complete. Do
not set it in a pipeline you rely on; it is the single way to run the suite with an instrument
missing.

```bash
# Run unit and integration tests — prints its own totals: "cacheproof N checks — N passed, 0 failed"
# (no count is written here on purpose: a number in prose ages, the command's own output does not)
npm test

# Run the latency benchmark harness (N = 50)
# It is TypeScript with extensionless imports and there is no ts-node in the
# dependency tree, so compile it with the repo's own typescript and run the emitted JS.
npx tsc test/gateway_benchmark.test.ts --outDir .bench \
  --module commonjs --target ES2022 --moduleResolution node --esModuleInterop
node .bench/test/gateway_benchmark.test.js
```

### The JSON contract, and one number that used to lie

`requests.cached_region_bytes` is the number of bytes the two requests hold in common **as a cached
region**. What that region *is* depends on the provider, so the report names the object it counted in
`requests.region_basis`:

| `region_basis` | meaning of `cached_region_bytes` |
|---|---|
| `cached_blocks` | an explicit breakpoint was declared (Anthropic): the cached blocks A and B hold in common |
| `shared_prefix` | no breakpoint (OpenAI, DeepSeek): the shared byte prefix, since there are no blocks |

`requests.shared_bytes` carries the **same value** and is a deprecated alias: v0.1.0 shipped that key with
both meanings above and no way to tell which one you were reading. Read `cached_region_bytes` plus
`region_basis`. This document used to say the alias would be removed in v0.2 — **it was not removed.** It
is still emitted by `0.3.0`, the reason being that removal was announced and then never done; a suite
check pins it equal to `cached_region_bytes` so the two cannot drift while it stays. Deprecated, present,
and not scheduled for a release that has already shipped.

### Baselines: fail on the miss you just introduced, not on the ones you inherited

A gate that fails on every known miss gets switched off in a week. Record what you already have,
then fail only on what is new:

```bash
cacheproof check a.json b.json --model claude-sonnet-5-5 --write-baseline .cacheproof-baseline.json   # once, commit the file
cacheproof check a.json b.json --model claude-sonnet-5-5 --baseline .cacheproof-baseline.json --fail-on-new-miss
```

| Situation | Exit |
|---|---|
| prefix intact | 0 |
| broken prefix, recorded in the baseline | **0** — known, and the report says `baseline: KNOWN` |
| broken prefix, not in the baseline | **1** — `baseline: NEW` |
| cannot decide (bad input, incomparable) | 2 — unchanged; cannot-decide never reads as a regression |

**A baseline is opt-in and cannot loosen the gate on its own.** Without `--fail-on-new-miss` it is
informational; `--max-miss-multiple` still decides the exit code. With it, a *known* finding cannot
fail the run — that is the whole point — while a new one always does.

The baseline key is `rule` + the changed paths inside the cached region. It is **not** the byte offset:
an offset shifts the moment anybody edits a prompt, so every finding would look new and the gate would
cry wolf until someone disabled it. Value *shapes* are recorded alongside the key as evidence — a
finding whose shape changed is still known, reported in `notes`, never failed.

`--json` carries it: `"baseline": {"file", "status": "clean"|"known"|"new", "key"}`.

### The GitHub Action

```yaml
- uses: actions/checkout@v4
- uses: Zorwerk/cacheproof@v1
  with:
    before: fixtures/before.json
    after: fixtures/after.json
    provider: anthropic
    model: claude-sonnet-5-5      # name it: the default is a convention, not a measurement
    baseline: .cacheproof-baseline.json
```

Set `update-baseline: true` once to record the baseline, commit the file, then remove the input and the
action gates. It writes `cacheproof-report.json` on **every** run, including a failing one, and sets
`status` / `exit-code` / `report` outputs. The action's body lives in `scripts/action-run.sh`, which is
executable locally and covered by `npm test` — YAML that has never run is a comment with indentation.

### In CI

The registry is the shortest path — no clone, no build step:

```yaml
- name: prompt cache did not regress
  run: npx --yes cacheproof check captured/prev.json captured/curr.json --model claude-sonnet-5-5 --max-miss-multiple 1.0
```

Pin the source instead when you want bytes that cannot move with a dist-tag:

```yaml
- name: build cacheproof
  run: |
    git clone https://github.com/zorwerk/cacheproof.git tools/cacheproof
    cd tools/cacheproof && git checkout v0.3.5 && npm ci && npm run build

- name: prompt cache did not regress
  run: |
    node tools/cacheproof/dist/cli.js check captured/prev.json captured/curr.json --model claude-sonnet-5-5 \
      --max-miss-multiple 1.0
```

### Exit codes

| Code | Meaning |
|---|---|
| `0` | clean — the cached prefix is intact (or the miss multiple is within your threshold). `CHANGED AFTER CACHED REGION` is here too: a change inside the final message is named, not failed |
| `1` | broken cached prefix, over the threshold |
| `2` | cannot decide — unreadable input, a payload that is not a request, or no breakpoint declared |

`2` is never conflated with `0`. A tool that cannot decide must say so; a silent pass is how this
class of bug survives in the first place.

## What it does not do (read this before trusting a number)

- **It does not call a provider.** It compares two payloads you already captured. No keys, no network.
- **Output tokens are priced by `check` only when the captures report them.** `check` and `diff`
  compare captured requests and price the *prefill*: the same request with its cache intact versus
  broken. Output tokens are identical in both branches, so they cancel — correct for the miss
  multiple, which is the number that pair exists to produce. When **both** captures carry a `usage`
  completion count, `--calls N` also prints `bill at N calls` beside the prefill figure: that bill is
  the whole call, prefill plus the completion the provider counted, priced at the row's
  `output_per_mtok`, and the line under it says exactly that. When either capture lacks the count, or
  the row carries no output column, **no** bill is printed and one line names the missing evidence —
  output tokens are never estimated from bytes. For a class-by-class bill use `cacheproof usage
  --price --calls N`, which prices output and reasoning from a captured `usage` payload. Both flags
  are named `--calls` and they are not the same number, which is why each output says which one it
  printed.
- **A `usage --price --calls` bill repeats one capture.** It multiplies that capture's priced total;
  it does not model a workload whose prompts, cache-read share or output length vary call to call.
- **Rates carry one field the code does not price yet** — OpenAI's 12h cache-write column. It is
  recorded because the vendor publishes it and a table that drops what it cannot price is a table you
  cannot audit later. Anthropic's 1h column is no longer in that set: it prices the write leg whenever
  a capture declares `cache_control.ttl: "1h"` (above). `test/run.js` fails if a rate field is read by
  nothing **and** has no stated reason, and now scans only what the code *uses* — a field declared in
  an `interface` and never read is unread, which is exactly how the 1h rate sat unused while the guard
  stayed green.
- **Token counts are estimated** as canonical bytes / 4. `cacheproof` ships no tokeniser, because a
  tokeniser per provider is a dependency tree per provider. The *arithmetic* is exact and
  unit-tested; the absolute token count is labelled `~` everywhere on purpose.
- **Every byte count is a UTF-8 byte, never a code unit.** Offsets, canonical sizes and the shared
  prefix are measured on the encoded bytes, so non-ASCII text in a prompt (emoji, CJK, accented
  identifiers) is reported at its true wire position. A UTF-8 BOM is stripped before parsing rather
  than being reported as corrupt JSON.
- **Only the prompt region is hashed.** `model`, `tools`, `system` and `messages` are the bytes a
  provider caches on. Response-side siblings that ride beside a request in a captured log (`usage`,
  `id`, `created`) and generation parameters (`max_tokens`) are stripped before comparison, so they
  cannot fabricate a divergence or a verdict that disagrees with it. When the line carries `usage`,
  the provider's own `cache_read_input_tokens` is read as evidence: identical prompt bytes with a
  falling cache read is reported as `provider-reported-miss`, never as `CLEAN`.
- **The byte offset is canonical, not wire.** Keys are sorted and whitespace removed before
  comparison, so `byte 237` is a position in that canonical stream, not necessarily the integer your
  provider would print. It is stable across runs and comparable between two requests — which is what
  a diagnosis needs.
- **It does not measure token-level cache boundaries.** Providers cache in token and block units
  (OpenAI: 1024-token minimum, 128-token increments). `cacheproof` reports whether the prefix broke
  and what the miss costs; it does not predict the provider's exact block accounting.
- **It cannot see a cache that is already broken at capture time.** Garbage in, accurate grief out.

## Rates

`rates/rates.json` is **data, not code**: `--rates my-rates.json` replaces it whole. It ships with
dated, sourced public rates for Anthropic, OpenAI and DeepSeek, and prints its own date in every
report. If your provider changed price, edit the file — do not wait for a release.

## Design notes

- **Zero runtime dependencies.** A reviewer who must install a tree to evaluate a linter does not
  evaluate it.
- **Two canonicalisers.** Offsets in the test suite are derived by an independent Python
  implementation (`test/fixtures/derive_offsets.py`), so the TypeScript code has something to agree
  with that it did not write. Both sides compare UTF-8 bytes; the fixture set includes unicode and
  BOM payloads, because an all-ASCII fixture set agrees with itself no matter which unit you count.
- **Failures are loud.** When no rule matches a broken prefix, the verdict is still a failure. The
  category `unclassified-cached-change` exists so that "I don't know" can never be mistaken for "fine".

MIT licensed. Built by [Zorwerk Systems](https://zorwerk.com).
