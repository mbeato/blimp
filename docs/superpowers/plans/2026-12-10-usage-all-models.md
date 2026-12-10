# Usage: price every model used on this server, and count Antigravity

Worktree `/Users/mbeato/blimp-chat`, branch `mac-chat`. `export PATH="$HOME/.bun/bin:$HOME/.local/bin:$PATH"`. No push, no install, no service restart, never touch `/Users/mbeato/blimp`, never write to `~/.blimp/usage/usage.db` (the live store) or any live session: tests use temporary folders, as `test/usage-*.test.ts` do. Commits in the repo's style with **no `Co-Authored-By` and no Claude or AI attribution**. If the code does not fit this plan, stop and report.

Research with file paths, line numbers and sources: `/tmp/claude-1000/-Users-mbeato-blimp/f8afc0ef-9d34-4196-96df-76cfbfa046d4/scratchpad/usage-research.md` (read it first, both parts). It was gathered by a helper: **re-check every price below on the provider's own page yourself before you write it** (WebFetch), quote the line you read in your report, and if a page disagrees with this plan, use the page and say so. Never write a price you did not read on a page; a model stays "no price" instead.

## Part 1: prices (`src/usage/prices.ts` + its tests)

USD per million tokens. Follow how the existing entries of the same provider are written (which fields a Codex entry sets, how a model with no cache-write price is written).

| model id as logged | input | cached input / cache read | output | page |
|---|---|---|---|---|
| `GLM-5.4` | 1.40 | 0.26 | 4.40 | docs.z.ai/guides/overview/pricing |
| `GLM-5.3` | 1.40 | 0.26 | 4.40 | same |
| `GLM-5.3-Flash` | 0.15 | 0.03 | 0.50 | same |
| `gpt-6.2-astra` | 8.00 | 0.40 | 40.00 | developers.openai.com/api/docs/pricing |
| `gpt-6-luna` | 0.10 | 0.01 | 0.50 | same |
| `morph-dsv41flash-abliterated`, `morph-dsv41flash` | 0.30 | 0.006 | 1.20 | api-docs.deepseek.com/quick_start/pricing, `deepseek-flash`, the standard (peak) rate |
| `gemini-4-neon` | 3.00 | 0.15 | 15.00 | aistudio.google.com/docs/pricing |
| `gemini-4-hydrogen` | 1.50 | 0.075 | 7.50 | same |
| `gemini-4-carbon` | 4.00 | 0.20 | 20.00 | same |

- The two Morph ids: the owner says they are DeepSeek 4.1 Flash served by Morph, and wants DeepSeek's list price. Say so in a comment. Morph's own page could not be read (HTTP 429): try it once; if it gives a price for these ids, report it but keep DeepSeek's unless it is the same.
- `morph-kimik31` (5 replies): no price found. Try Morph's page and Moonshot's own pricing page once each; if neither gives it, leave it unpriced and say so.
- Z.ai lists cache storage as "Limited-time Free": no write surcharge for GLM (write tokens at the input price, or however the table expresses "no separate write price").
- Model ids are matched exactly after `modelKey`'s normalising (`prices.ts`): check the GLM ids' capital letters match what is logged.

Tests: each new id has a price; a cost check for one GLM row and one Morph row with input, cache read and output.

Commit: `blimpd: prices for the GLM, Morph, Gemini and newer Codex models`.

## Part 2: count Antigravity (`src/usage/scan.ts` and what it uses, + tests)

What the logs hold (research part C):
- Files: `~/.gemini/antigravity-cli/brain/<conversation-uuid>/.system_generated/logs/transcript.jsonl`. Read ONLY that file per conversation: `transcript_full.jsonl` and the chunked copies repeat the same replies. Check whether `src/antigravity.ts` already has a helper for this folder (and an env override) and use it.
- A reply with usage is a line like `{"step_index": 8, "source": "MODEL", "type": "PLANNER_RESPONSE", "created_at": "2026-12-09T21:13:15Z", "model": "gemini-4-neon-high", "input_tokens": 28353, "cache_read_tokens": 27744, "output_tokens": 475, …}`. Counts are per reply, not running totals. Lines without `input_tokens` are not replies.
- `input_tokens` includes the cached part (28353 with 27744 cached). Verify this on a few real conversations (for example: is `cache_read_tokens` ever larger than `input_tokens`?) and store input and cache read the way the Codex reader does for the same situation, so a reply is not charged twice.
- Model: the logged name has an effort suffix and sometimes `-tiered` (`gemini-4-neon-high`, `gemini-4-hydrogen-tiered-xhigh`, `gemini-4-hydrogen-tiered-high`). Store the family (`gemini-4-neon`, `gemini-4-hydrogen`): strip a trailing `-(low|medium|high|xhigh)` and a `-tiered` before it. This mapping is an inference: say so in a comment. A name that does not fit is stored as logged (it then shows as "no price").
- Account: a new one, `antigravity`, beside the existing account names. Find every place that lists or labels accounts (`grep -rn '"codex"' src app/src --include=*.ts --include=*.tsx | grep -v test`): the summary, the CLI (`blimpd usage`), the HTTP usage endpoints, the Mac app's usage views and labels. Add Antigravity wherever Codex has its own label or colour; where accounts are handled generically, nothing is needed.
- Project: the conversation's working folder if the transcript or a file beside it names it (look at one real conversation folder; `src/antigravity.ts` may already find it for the session list); else what the reader uses for an unknown project.
- Skipping read files, offsets, a file that shrinks or disappears: exactly as the Codex path does (the `files` table). No `seen` de-duplication is needed if only `transcript.jsonl` is read; say if you find a reply repeated inside one file.
- A scan that finds the Antigravity folder missing does nothing and does not fail.

Tests (`test/usage-scan.test.ts` style, temporary folders): a conversation with two replies gives the right rows (model family, tokens, hour, account); `transcript_full.jsonl` beside it is not counted; a second scan after one appended line adds only that line; a missing folder is fine; an odd model name is kept as logged.

Then, read-only against the real logs: run the reader's parsing over the real Antigravity folder WITHOUT writing to the live store (a temporary store, or a dry-run script) and report the totals per model family and the list-price cost, so the owner sees the number before it is installed.

Docs: `docs/DESIGN.md` usage part (what is scanned, the new account, the price list's sources), and `README.md` only if it names what usage counts.

Commit: `blimpd: usage counts Antigravity sessions` (+ `App: …` if the Mac app needed a label).

## Checks and report

Root `bun test --parallel`, `cd app && bun test src`, `bun run build`, and `bun run e2e` only if the app changed. Report: each price with the quoted line and URL, what you verified about `input_tokens`, the dry-run totals, files changed, commit hashes, exact test totals, what stayed unpriced and why.
