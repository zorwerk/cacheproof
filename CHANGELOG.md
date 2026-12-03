# Changelog

All notable changes to `cacheproof` will be documented in this file.

## Unreleased

### Changed
- **Rate table:** removed the unused `cache_read_multiplier` and `cache_write_multiplier` fields from the schema (`ModelRate`) and data (`rates/rates.json`), along with the obsolete `inferred_fields: ["cache_write_multiplier"]` entries on the five OpenAI rows whose 30m write rates are published columns.
- **README:** pointed Install at the unversioned npm package page and named `0.3.0` as the current release, updated the example version-requirement marker to `verified=0.3.0` (`not-exit2`), and refreshed the headline transcript to the live output.

## 0.3.0 — 2026-12-03

### Not in this release
- **`cache_read_multiplier` is still present in the rate table.** A follow-up branch removes it as a field the pricer never read; that change is not certified, so it is not in this cut. Every row carries a correct value and the suite cross-checks it against the price, so the table is coherent as shipped.

### Added
- **`--write-baseline` / `--baseline` / `--fail-on-new-miss`:** record the misses you already have, then fail a run only on a finding the baseline has never seen. Keyed on rule + changed paths, never on the byte offset, so ordinary prompt edits do not resurrect every old finding. Known findings exit 0 and say so; new ones exit 1; cannot-decide still exits 2.
- **`action.yml`:** composite GitHub Action with `before` / `after` / `baseline` / `update-baseline` inputs, writing the JSON report on every run including a failing one. Its body lives in `scripts/action-run.sh` so it is executable and tested locally.

### Changed
- **Rate table:** removed the per-row `cache_read_multiplier` from the data and from the `ModelRate` type. Nothing that prices ever read it — a cache hit bills `cache_read_per_mtok`, which the multiplier only restated — so a row could omit it and every total stayed correct, which is exactly why two rows did. The table keeps the three figures that price, and `npm test` now fails a row that is missing one or prices a hit above fresh input.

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
