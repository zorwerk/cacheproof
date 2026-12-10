# Changelog

All notable changes to `cacheproof` will be documented in this file.

## Unreleased

### Added
- **The flags figure has a command in the tree: `1 of the 96` pairs, measured — not carried forward
  from prose.** `scripts/flags-silent-matrix.js` runs every declared flag against the six
  fixture-driven commands twice — the same argv with the flag and without it — and compares stdout,
  stderr and exit code byte for byte; `scripts/flags-audit.js` grades declaration against read site,
  flag by flag. On this tree the matrix prints **1 of the 96 pairs byte-identical** (`diff --provider`,
  which is read — an Anthropic capture with no breakpoint is refused under `--provider anthropic` and
  compared under `--provider deepseek` — but invisible on the fixture pair the matrix uses), **57
  refused by name on stderr** and **38 that changed the run**; the audit prints **16 flags in the
  parser, 16 read, 0 declared-but-unread**, and **85 of the 101 command × flag pairs outside their
  command's row refused by name at run time** — measured by running each pair rather than inferred
  from the table, because the other 16 (`--help`, `--version`) are answered before the refusal loop
  and exit 0. The `51 of 96` figure this replaces was measured at `88ce6a6`, before a flag a command
  does not read was refused at all: most of those pairs now exit 2 with the flag named, so the two
  numbers count different things and the old one is not carried forward. Both scripts read their
  tables out of `src/cli.ts` and refuse to run — exit 1 — if that parse is not the set the built CLI
  exports (`ACCEPTED_FLAGS`, and `COMMANDS` for the commands each drives); the audit additionally
  parses `COMMAND_FLAGS` to grade each flag against the commands that honour it. Run
  `npm run build && node scripts/flags-silent-matrix.js .` and `node scripts/flags-audit.js`.
- **`check --calls N` prints a whole-call `bill at N calls` beside the prefill figure.** One flag name
  used to mean two different numbers: `usage --price --calls N` printed a bill including output, while
  `check --calls N` printed prefill only. When **both** captures carry a `usage` completion count
  (`usage.completion_tokens`, `usage.opencode.tokens.output` or `usage.output_tokens`), `check` now
  prices the output leg at the resolved row's `output_per_mtok` and prints
  `bill at N calls: … with the cache vs … without`, with one line saying how it relates to the prefill
  figure (which is never replaced). The count is the capture's own — read from B, the request this run
  prices, with a note when A disagrees — and output is never estimated from bytes. No captured count,
  only one capture carrying it, a provider-reported miss, or a rate row with no `output_per_mtok`:
  **no bill**, and one line names the missing evidence instead of billing zero. `--json` carries a
  `bill` block beside `prefill` (`prefill` keeps its exact shape) and `bill_withheld` when there is
  none.
- **`usage --price --calls N` prints a whole-call bill.** Every token class is priced — output and
  reasoning included, which `check`'s prefill figure deliberately is not — so the line reads
  `bill at N calls` and the assumption under it is printed rather than inferred: one capture's shape,
  multiplied. `--json` carries `pricing.calls`, `pricing.extrapolated_usd` and
  `pricing.extrapolated_peak_usd`. It takes one capture and refuses two (exit 2), because a bill for
  the average of two shapes is a figure about no capture.

### Fixed
- **A gateway-suite failure is a named check now, not an uncaught throw that ends the run.** `test/run.js`
  spawned the gateway child with a bare `execFileSync`: when that child exited non-zero the throw escaped
  the runner, and the suite exited **1 with no `cacheproof N checks` line and no `FAIL` line** — reproduced
  on this tree today (`Error: Command failed: … test/gateway.test.js`, 0 totals, 22 lines of stack) by
  zeroing the child's own assertion threshold. The child's cause was available the whole time
  (`AssertionError [ERR_ASSERTION]: … ratio 0.02 (max 0)`) and was thrown away with the process. Both
  spawned children — the gateway suite and the EPIPE probe — are now wrapped, and a non-zero child becomes
  **one named failure carrying its own cause**: `FAIL gateway v0.2 :: gateway test suite exited 1 —
  AssertionError [ERR_ASSERTION]: …` with the child's `tests/pass/fail` counts and output tail, after which
  the run continues and prints totals (`cacheproof 580 checks — 579 passed, 1 failed`). Not retried with
  backoff, deliberately: a retry re-runs a child that already failed for a reason, and a genuine gateway
  regression would flip green on the second attempt. The runner also installs an
  `uncaughtException`/`unhandledRejection` handler that prints the totals collected so far plus one named
  `FAIL suite crashed at section <x>` and the stack, so no future unguarded throw can produce a red that
  names no rule and counts no checks. **Green totals are unchanged at 581 checks** — no check was added:
  the passing path still runs its two gateway checks, while a run that loses the child counts 580 because
  those two are replaced by the one named failure. In the same edit, the gateway check's message prints
  the number the child actually ships — `all 21 unit & integration tests`, read from the child's own
  `tests <n>` line — instead of the stale `all 9`.
- **The action's capability guard can no longer call a correct build "too old to gate".** The guard
  decided `--help` support with `printf … | grep -q -- --baseline` under `set -o pipefail`; `grep -q`
  returns at its first match and closes the read end, so the writer's EPIPE (status 141) becomes the
  pipeline's status and inverts the test. Measured on the shipped 3 388-byte help text: **7 of 5 000**
  guard executions under load took the "too old" branch on a build whose `--help` lists the flag (the
  full suite went red on 1 of 4 sampled runs); with a `--help` larger than one pipe buffer the same
  inversion is deterministic — 20 of 20. The decision is now the shell's own `case` match on the help
  text: no pipeline, no external binary, nothing for `pipefail` to invert. The refusal now reports how
  many bytes `--help` produced, so a short read reads as a read problem instead of a version fact, and
  a `--help` that prints nothing (exit 0) is reported as a broken install rather than an old one. The
  guard still refuses a build without `--baseline`, pinned from both directions with a hostile `grep`
  on `PATH`. 572 → 579 checks.
- **Every child-document parse in the suite fails by name instead of killing the run.** The same
  one-line `COMMAND_FLAGS` omission that made `price --calls --json` a stack trace reached six more
  `JSON.parse(<child stdout>)` sites — `check --calls --json` (bill section, and the cap-3
  reconciliation inside its `try/finally`), `usage --price --calls --json` (cap-3 and off-peak
  reconciliation), `price --json` (write block) and `usage Anthropic --json` (reasoning class) — plus
  a seventh that dropping a flag found (`usage cap-3 --json`, whose `run(...)` sat on its own line)
  and the three action-entry-point reads whose files the action script writes only on success. Each
  runs its child once, parses under `try`, and fails a named pin printing `exit N · stdout … ·
  stderr …`; every pin downstream of those documents reads them defensively (`no document`), so a
  missing document is a red check, never a throw. Instrument only — no CLI output change, `src/`
  untouched: 563 → 572 checks on the unmutated tree, and a build that used to end in a traceback
  with zero FAIL lines now ends in `N checks — X passed, Y failed` with the pin named.
- **The suite's `price --calls --json` pin fails as a named check, not a stack trace.** Dropping
  `--calls` from `price`'s `COMMAND_FLAGS` row — a one-line table omission — makes that child exit 2
  with empty stdout, and the unguarded `JSON.parse` then killed the whole run with
  `SyntaxError: Unexpected end of JSON input`: exit 1, **zero** FAIL lines, no `N checks` total. Red,
  but the operator got a traceback instead of the pin that broke. The parse is guarded now, a named
  pin prints the exit code and a one-line stdout/stderr snippet, and the four pins that read the
  document fail by name (`no document`) instead of throwing. Instrument only: no CLI output changes.
- **`check` prices every leg on one rate basis, decided from the capture's `created`.** It
  used to read only the peak columns — `input_per_mtok`, `cache_read_per_mtok`,
  `cache_write_per_mtok` — while `usage --price` read the capture's timestamp and switched its whole
  bill to the `offpeak_*` columns, so one captured exchange outside DeepSeek's peak window was billed
  at 2× by `check` and 1× by `usage`. The basis is now decided **once per run** from request B's
  `created` and applied to every leg — prefill, cache write, and the `bill at N calls` output leg —
  so no report can carry two bases. `computePrice` takes an explicit `basis` (default peak;
  `price --tokens-*` reads no capture and stays peak), the report prints
  `basis  off-peak: created …` / `basis  peak (no created timestamp in the payload)` in `usage`'s own
  words whenever the row can price both bases, and `--json` always carries
  `basis: { basis, reason, from_created }`. A `created` that is not non-negative epoch seconds is
  exit 2; a row that could only honour off-peak for some of its legs (a write leg under an off-peak
  bill) is refused rather than half-billed. Captures with no `created` — every existing transcript —
  price exactly as before.
- **A flag is now accepted only by the commands that read it.** The parser knew every flag and
  `--help` advertised each one once, but 42 advertised command/flag pairs (measured by the sweep
  against the previous build: 110 cells, `diff` 6 of them) dropped what they were handed and exited
  0 with output byte-identical to the same run without the flag — 29 exited 0, 2 exited 1 because
  that `check` pair is over its gate, and the 11 `gateway` cells were killed at the sweep's window,
  so their silence is "the run was still up", not "the run agreed": `check --tokens-prefix 640`,
  `diff --calls 10`, `diff --max-miss-multiple 5`, `price --baseline b.json`, `rules --json` and
  `gateway --calls 10` are the shape of it. Those are the `usage --price --calls N` defect one
  command over, and silence reads as arithmetic. A single per-command table in `src/cli.ts` now
  decides, and any flag outside the command's row is exit 2 with the flag named on stderr together
  with the commands that do read it. That includes the `help` and `version` COMMAND spellings: they
  read no option, and used to print the bare document whatever they were handed (`cacheproof help
  --json`, `cacheproof version --calls 5` exited 0); the `--help`/`--version` FLAG form still just
  prints. `--port`/`--upstream` are advertised in `--help` for the first time (the parser accepted
  them; the help never mentioned them), `usage` refuses `--provider`/`--model`/`--rates` without
  `--price` instead of ignoring them, and the `--model` help line no longer claims a refusal that
  does not happen — `usage --price` reads it to override the payload's reported model. `test/run.js`
  asserts the help flag set equals the parser's accepted set and sweeps every advertised flag across
  every command, `help`/`version` included (140 cells; change or named refusal — never a silent
  no-op). Against the previous build that suite prints 66 silent cells: the 42 above plus 24 on
  `help`/`version`. The gateway row derives its ports from the test process so two suites running in
  this repo's worktrees cannot collide, and a baseline that never reaches the listening line is
  reported as such instead of grading every cell "identical". The sweep's COMMAND set is read from
  the table's keys (`COMMANDS`), not from the test file's own row list — the row list was the one
  denominator still grading itself, so a command added with no row would have been swept zero times
  while every total still passed — and every command × flag cell must be graded except the two
  `help --help` / `version --version` spellings, which print the same document either way; the
  comparison is an equality, so an exception that is no longer needed is red too.
- **`check` prices a 1h cache write at the 1h rate — and says which rate it used.** The
  capture declares the lifetime (`cache_control.ttl`); the pricer reads it off request B and bills
  the write leg at `cache_write_1h_per_mtok` when it is `"1h"`. Before this, `cache_write_1h_per_mtok`
  was declared in the rate table and in the `ModelRate` type and read by **nothing**, so a capture
  asking for a 1-hour entry was billed at the 5-minute rate (2.5 vs 4.0 USD/Mtok on
  `claude-sonnet-5-5`) with no line in the report admitting it. Now: a capture that declares no TTL
  keeps the 5m rate and the report states it as an assumption (`write rate: 5m — 2.5 USD/Mtok (no
  cache_control.ttl on the cached blocks, so the 5m default is assumed)`); a 1h capture on a row that
  carries no 1h column is **exit 2 naming the field**, never a 5m fallback; an unknown lifetime
  (`"2h"`) or two lifetimes across breakpoints is exit 2, because one write leg is one rate. The hit
  leg is unchanged. `--json` carries `price.write` (`rate_per_mtok`, `rate_field`, `ttl`,
  `ttl_source`, `declared_at`) from `check` and `price`. `cache_write_1h_multiplier` is read at the
  point of use: a row whose 1h column contradicts its own multiplier is refused rather than billed.
- **The unread-rate-field guard no longer counts a type declaration as readership.** A field named
  only in an `interface` is the shape a value must have, not a place a value is used — which is
  exactly how `cache_write_1h_per_mtok` sat unused while the guard stayed green. The scan strips
  `interface` bodies first, so a field that survives only in its declaration now fails as unread.
- **`usage` now refuses the flags it never honoured.** `--calls` (without `--price`),
  `--max-miss-multiple`, `--baseline`, `--write-baseline` and `--fail-on-new-miss` were accepted on
  `usage` and silently ignored: `usage f.json --baseline b.json` exited 0 having read nothing, and
  `usage --price --calls N` — advertised in `--help` — printed no figure at all. Each is now exit 2
  with the flag named on stderr, the same rule `--price` already applied in the other direction.

## 0.3.5 — 2026-12-05
<!-- ships: 43a16a1 -->

### Fixed
- **A change inside the final message plus an appended turn is now named instead of reported `CLEAN`** — `changedAfterCachedRegionOffset` fired only when *every* changed path sat inside the final message, so an in-place edit of that message followed by one appended turn printed `CLEAN` under a shared figure smaller than the prompt; it now fires when *any* changed path is inside the final message, and a change in the cached prefix still classifies BROKEN, so append-only growth stays `CLEAN`. <!-- by: 6b0ef45 -->

## 0.3.4 — 2026-12-05
<!-- ships: ec507fd -->

### Changed
- **Both provider cost figures are printed on one line** — `list_cost`, labelled `reported (list price)`, and the payload's `allowance`, labelled `reported (undefined by provider)` — with their ratio and `billing_source`, and neither named the winner. `measured` is scoped to "read from the payload". <!-- by: 8d6e217 -->
- **The rounding that causes the delta is named in the output:** "provider rounds at 8 dp". <!-- by: 8d6e217 -->
- **The rates blob the recorded payloads are priced against is pinned** — `test/provider-usage/CAPTURE.md` names `d41690e5f6…adde`, the sha1 of `rates/rates.json` in this tree; the suite compares that blob, not any hash that appears in the doc. <!-- by: 6eead85 -->
- **`CAPTURE.md` records what the captured pages show** — the 14-line rate block is identical across the captured blobs, not the whole `deepseek-flash` row. <!-- by: 09b2a3a -->

### Fixed
- **The hash covers the prompt region, and a provider-reported miss is a MISS, not a hit** — `ingest.promptRegion()` scopes the hash to `model`, `tools`, `system` and `messages`, so response-side siblings (`usage`, `id`, `created`) and `max_tokens` are no longer counted as prompt bytes and the canonical bytes, the divergence offset, the structural diff and both price totals run over the same region; when the prompt region is byte-identical and the provider's own `usage.cache_read_input_tokens` fell, the verdict is `provider-reported-miss`, printed as PROVIDER-REPORTED MISS with exit 1, and an unchanged cache read does not fire. <!-- by: f163b32 -->

## 0.3.3 — 2026-12-04
<!-- ships: 6ce6e46 -->

### Changed
- **The install instructions name `0.3.3`** — the install sentence, the two registry-verification commands, the sha256sum line and the CI checkout pin — and the headline transcript is regenerated from a real run of the same command (exit 1, as the page states), not relabelled. <!-- by: 6ce6e46 -->
- **The provenance header says "field is not printed"**, which is what the suite enforces — DeepSeek's `$0.30` write column is a field the page does not print even though the value also appears as the cache-miss rate. <!-- by: 697b078 -->
- **`src/price.ts` no longer claims no vendor prints a cache-write rate.** OpenAI does publish 30m and 12h write columns; no write leg is priced because its cache is implicit and the pricer reads a write rate only on the explicit branch. <!-- by: 697b078 -->
- **The gateway banner reads the version instead of inventing one** — a `0.3.2` install introduced itself as `v0.2.0`. Five hand-written literals became one constant in `src/version.ts`, guarded by two checks. <!-- by: 8c79a94 -->

### Added
- **The README's prose and its example marker are compared** — the prose had claimed verification of `0.3.2` on a date before `0.3.2` existed. <!-- by: 697b078 -->
- **A section of this file may not claim a change absent from the release it names**: every versioned section declares its publish commit and every bullet declares the commit that made it, and the suite refuses any bullet whose commit is not an ancestor of the release. <!-- by: 697b078 -->

### Fixed
- **The DeepSeek provider note no longer states the same sentence twice.** <!-- by: 697b078 -->

## 0.3.2 — 2026-12-04
<!-- ships: 844bd6f -->

### Changed
- **Every rate note now cites the page that actually prints the claim.** `gpt-4o` is no longer called "live" — its own page prints `Status: Deprecated` — so the note says the alias still prices while the vendor status is Deprecated. "Cache-write pricing is not an additive fee" is quoted from OpenAI's **prompt-caching guide**, not the pricing page, which never uses the word; Anthropic's free-refresh sentence is likewise the caching guide's, quoted verbatim. `claude-opus-4-1` (retired August 5, 2026) and `claude-opus-4` (retired June 15, 2026) cite `model-deprecations`, the only page that prints retirements, and `claude-opus-4-5` gained the deprecation note it never had: `Deprecated`, retiring January 22, 2027, replacement `claude-opus-5-5`. <!-- by: fab3f55 -->
- **DeepSeek notes state what the page prints.** It printed three rates and no cache-write column on 2026-12-03, so the write column is recorded as this project's internal default — a write billed as an input — never a vendor rate. The peak window restores the vendor's "excluding Chinese public holidays", with holidays off-peak in full. <!-- by: 098d973 -->

### Added
- **Two gates, both proved able to fail.** A row claiming `RETIRED` or `DEPRECATED` must cite `model-deprecations` — proved by stripping the citation and watching it fail, naming the row. And no sentence in `README.md` or `rates/rates.json` may assert what a vendor charges (`charges no`, `does not charge`, `no write fee`, `waives`, `free`), with no citation escape: the first version of that gate allowed one and a JSON note carrying three URLs let the banned sentence ride in beside them, so it was replaced rather than tuned. <!-- by: 280d636 -->

### Fixed
- **The latency row distinguishes an added figure from an absolute one:** `+0.54 ms added` (the extra time the proxy puts in front of a fetch) beside `0.54 ms absolute` (the whole time a cached hit takes) previously printed two identical numbers for different quantities, unlabelled. <!-- by: e88c419 -->

## 0.3.1 — 2026-12-04
<!-- ships: cbc6636 -->

### Added
- **`cacheproof usage` (checkpoint 1):** reads a provider `usage` payload and prints the five token classes — input, cache-read, cache-write, output, reasoning — each with the path it came from. No pricing at this checkpoint. <!-- by: 48df652 -->
- **`test/provider-usage/`:** three real provider payloads with their provenance, and `CAPTURE.md` recording per-call origin — provider, model id, call time, and the rates blob any pricing of them will use. <!-- by: 5c4c04b -->

### Changed
- **Rate table:** removed `cache_read_multiplier` and `cache_write_multiplier`, twin fields the pricer never read, from the schema (`ModelRate`) and the data, together with the `inferred_fields` entries that named them. Nothing that prices consulted either one; a cache hit bills `cache_read_per_mtok`. <!-- by: e17d47d -->
- **README:** the QA seal sentence now states what it certified — release integrity: the anchor commit, the tarball's sha256 and the check suite — and states that it certifies no latency figure. Three vendor latency rows with no instrument anywhere in the tree were removed rather than sourced after the fact, the `30x–60x` comparison was withdrawn, and the headline transcript is regenerated from a real run instead of relabelled. <!-- by: a7e5fa6 -->

## 0.3.0 — 2026-12-03
<!-- ships: 6820ff2 -->

### Not in this release
- **`cache_read_multiplier` is still present in the rate table.** A follow-up branch removes it as a field the pricer never read; that change is not certified, so it is not in this cut. Every row carries a correct value and the suite cross-checks it against the price, so the table is coherent as shipped.

### Added
- **`CACHEPROOF_ALLOW_OFFLINE` is documented above `npm test`** — what the hatch does, why offline CI needs it, and that an accepted offline run still prints and counts the skip. <!-- by: f21342f -->
- **`--write-baseline` / `--baseline` / `--fail-on-new-miss`:** record the misses you already have, then fail a run only on a finding the baseline has never seen. Keyed on rule + changed paths, never on the byte offset, so ordinary prompt edits do not resurrect every old finding. Known findings exit 0 and say so; new ones exit 1; cannot-decide still exits 2.
- **`action.yml`:** composite GitHub Action with `before` / `after` / `baseline` / `update-baseline` inputs, writing the JSON report on every run including a failing one. Its body lives in `scripts/action-run.sh` so it is executable and tested locally.

### Fixed
- **`--upstream` discarded a base path.** `new URL(req.url, base)` resolves a leading-slash path against the origin, so `--upstream https://opencode.ai/zen/go/v1` plus `POST /chat/completions` requested `https://opencode.ai/chat/completions` and the vendor answered 405. Five of six adopter shapes were broken — the OpenAI SDK's `/v1` base, a deep sub-path, and Azure's `/openai/deployments/<id>` with a query string among them. Both call sites fixed; the base path is preserved and never doubled.
- **Rate table:** OpenAI cache-**write** rates were 20% low (1.0x where the vendor publishes 1.25x) and the note claimed the vendor does not publish them — it does, in dedicated 30m and 12h columns. `gpt-6.1-sol`/`gpt-6-astra`/`gpt-6-luna` corrected, `gpt-6.2-sol`/`gpt-6.2-astra` added, DeepSeek re-read (cache hit 0.02x, off-peak half of peak), Anthropic expanded to 16 current ids.

## 0.2.0 — 2026-11-25

### Added
- **Realtime Streaming Reverse Proxy Gateway:** Run inline with `cacheproof gateway --port <port> --upstream <url>`.
- **Zero-Copy Pass-Through SSE Teeing:** Directly streams Server-Sent Events (SSE) to downstream clients without chunk buffering (+0.673ms average proxy overhead on cache misses).
- **Sub-Millisecond In-Memory LRU Cache:** O(1) Map-backed cache serving deterministic hits in ~0.544ms TTFT with automatic TTL expiration.
- **Deterministic AST Canonicalization:** Recursive Unicode code-point JSON key sorting and function tool definition alphabetization so semantically identical requests with shuffled keys produce identical SHA-256 fingerprints.
- **Strict Sampling Semantics:** Automatic $T=0$ response caching and $T>0$ pass-through (`x-cacheproof-status: BYPASS`) to guarantee creative agent outputs are never artificially frozen.
- **Microsecond Response Telemetry Headers:** Every response exposes `x-cacheproof-status` (HIT/MISS/BYPASS), `x-cacheproof-key`, `x-cacheproof-overhead-ms`, and `x-cacheproof-latency-saved-ms`.
- **Comparative Gateway Benchmarks:** Empirical N=50 latency matrix comparing Cacheproof against Cloudflare AI Gateway, Portkey, and LiteLLM documented in `README.md`.
- **16MB Payload Guard & Abort Signal Cleanup:** Returns HTTP 413 on oversized payloads and cleanly terminates upstream requests on client disconnects.
- **Root Library Exports:** `cacheproof` can now be imported programmatically as a Node library exposing `MemoryLruCache`, `createGatewayServer`, `canonicalizeValue`, and `deriveGatewayKey`.

## 0.1.2 — 2026-11-04

### Fixed
- Fixed UTF-8 byte boundary alignment in span accounting and multi-byte character slicing.
- Fixed BOM stripping on UTF-8 JSON inputs.
- Fail-closed CLI argument parser rejecting unknown option keys with exit code 2.

## 0.1.1 — 2026-11-04

### Added
- Six structural prompt cache divergence rules (`volatile-above-breakpoint`, `tool-order`, `retrieval-insert`, `instruction-prefix`, `template-swap`, `unclassified-cached-change`).
- Up-to-date public rate tables for Anthropic, OpenAI, and DeepSeek.

## 0.1.0 — 2026-11-03

### Added
- Initial release of `cacheproof`: offline CLI linter detecting the exact byte and financial cost of prompt cache prefix divergence.
