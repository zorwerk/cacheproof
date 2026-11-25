# Changelog

All notable changes to `cacheproof` will be documented in this file.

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
