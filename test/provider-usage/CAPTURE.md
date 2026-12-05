# Real provider `usage` payloads — provenance

Three responses captured from a live provider on **2026-12-03** (19:08 IST), stored verbatim. They are
the fixtures the cost-truth instrument is judged against, and the reason they are here is that **a
figure nobody else can re-derive is not a measurement.**

## Provenance, per capture

| File | provider | model id (the response's own `model`) | call time (from `created`) | `created` |
|---|---|---|---|---|
| `cap-1.json` | opencode | `deepseek-v4.1-flash` | 2026-12-03 19:08:49 IST (Thu) | 1796305129 |
| `cap-2.json` | opencode | `deepseek-v4.1-flash` | 2026-12-03 19:08:53 IST (Thu) | 1796305133 |
| `cap-3.json` | opencode | `deepseek-v4.1-flash` | 2026-12-03 19:08:56 IST (Thu) | 1796305136 |

The times are not recalled: each is the epoch in that file converted with
`TZ=Asia/Kolkata date -d @<created>`, so anyone holding the file can reproduce the column.

**Rate table this fixture is priced against:** `rates/rates.json` at blob
`d41690e5f6005332708be24206f0453d86ddadde` — the blob this branch actually reads — introduced by
`697b078` on 2026-12-04, `as_of` `2026-12-03`. The captures were taken against the earlier blob
`a3d32a8b4099c4a4b105f080453df1fc2d59603b` (`1def665`). The two `deepseek-flash` rows are **not**
byte-identical: the row JSON differs — its trailing `note` prose was rewritten and `d41690e` adds
`inferred_fields: ["cache_write_per_mtok"]`. What **is** byte-identical is the 14-line rate block,
from the `"deepseek-flash": {` key through `"provenance": "verified",` — sha256
`900fa6fd64cf0c621cd150894d8b3247c9ed6c5769ffc7e0fa7c851e07b7eebb` in both blobs — and the numeric
rate fields are identical, so no figure in these captures moves when priced against either blob. The
payload's model id resolves to the row
`deepseek/deepseek-flash` through that row's **declared** `aliases` — exact string match, no fuzzy
fallback.

The payloads also carry the provider's **own** cost fields (`usage.opencode.list_cost` and
`usage.opencode.allowance`) alongside the token counts, and those two figures are ~40% apart:
`allowance/list` = `0.600000`, `0.600000`, `0.600074` across the three captures. The tool prints both
on one line, each labelled as the provider reported it — `list_cost` as `reported (list price)`,
`allowance` as `reported (undefined by provider)` — with the ratio and the `billing_source`, and it
**picks neither** as "the cost". Nothing in `src/` defines `allowance`, so it could be the amount
actually deducted or a quota; the tool does not guess on the reader's behalf. Only the delta against
`list_cost` is printed, and that delta names its cause ("provider rounds at 8 dp"). The word
`measured` is scoped to "read from the payload", never to "what you spent".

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
