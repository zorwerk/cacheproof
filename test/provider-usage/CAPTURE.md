# Real provider `usage` payloads — provenance

Three responses captured from a live provider on **2026-12-03** (UTC), stored verbatim. They are the
fixtures the cost-truth instrument is judged against, and the reason they are here is that **a figure
nobody else can re-derive is not a measurement.**

## How they were produced

```
POST https://opencode.ai/zen/go/v1/chat/completions
  model: deepseek-v4.1-flash
  temperature: 0
  max_tokens: 8
  x-opencode-session: <one session id reused across the three calls>
```

The three calls share one session and an identical, ~3,000-token `system` prefix, which is what makes
the third call a real cache hit. The request body and the session id are deliberately **not** stored:
the request is reproducible from the description above and the session id carries no meaning after the
fact. `grep -i authorization` over these files returns nothing — **there are no credentials here**, and
none were ever in the response.

## What each file demonstrates

| File | `input` | `cache_read` | `cache_write_5m` | `output` | `reasoning` |
|---|---|---|---|---|---|
| `cap-1.json` | 3033 | 0 | 0 | 3 | 0 |
| `cap-2.json` | 3033 | 0 | 0 | 8 | 8 |
| `cap-3.json` | **89** | **2944** | 0 | 8 | 8 |

`cap-3` is the one that matters: `89 + 2944 = 3033`, the same total prefix the first two calls paid for
in full. That identity is the whole point of the instrument — **a reader can check it with arithmetic
and a text editor.**

## Why these are committed rather than described

Iris gates the numbers, not the code: she re-derives every printed figure from the payload and the
documented rate. A fixture that lives only in a chat message or on one host is a draft — the same
lesson as the untracked runbook and the untracked review stills.

## What is deliberately NOT here

- No Anthropic or OpenAI response is captured, because capturing one costs a paid call and the
  instrument's parser for those shapes can be exercised from their documented field names. **If the
  instrument ever prints a figure for those providers, a real payload for each must be captured first** —
  a documented shape is not a measurement.
- No request bodies, no headers, no keys, no session ids.
