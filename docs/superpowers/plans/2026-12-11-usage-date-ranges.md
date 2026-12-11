# Usage: pick specific dates and ranges

**Goal:** the usage report (Mac app dialog, `blimpd usage`) can show any range of days, not only "the last N days up to today".

**Today:** `GET /usage?days=N&tz=M` (`src/server.ts`, near line 401) calls `summarize(db, { days, tz, now, ... })` (`src/usage/summary.ts`). The range always ends today. The Mac dialog (`app/src/components/UsageDialog.tsx`) has a `Range` choice: Today, 7 days, 30 days, All. `blimpd usage --days N` (`src/usage/cli.ts`) prints the same view.

## Global constraints

- Work in `/Users/mbeato/blimp-chat` on branch `mac-chat`. Never edit `/Users/mbeato/blimp`.
- `export PATH="$HOME/.bun/bin:$HOME/.local/bin:$PATH"` first.
- Commits: one per task, message style like the log (`blimpd: …`, `App: …`, `Docs: …`). **No attribution lines of any kind** (no Co-Authored-By, no "Generated with"). Stage files by name (`git add <file>…`), never `git add -A`.
- Do not touch the live server, live zmx sessions, or `~/.blimp`. Tests use their own temp folders.
- Match the code's style: short comments that say what the user sees, no new dependencies.
- An old app with a new server and a new app with an old server must both keep working.

## Task 1 — server: a range by dates

Files: `src/usage/summary.ts`, `src/server.ts`, their tests (`test/usage-summary.test.ts` or whatever the existing summary and server usage tests are called; find them with `grep -rl summarize test`).

1. `summarize` takes the range as either `days: number` (as now) or `from: string; to: string` (local days, `"YYYY-MM-DD"`, both inclusive). Keep the `days` form's results exactly as they are.
2. With `from`/`to`:
   - `to` later than today is cut to today. `from` earlier than the first day with a reply is cut to that first day (as `days` does now). If, after cutting, the range is empty (for example both dates before the first day, or `from` after today), return a view with `days: []` and zero totals, not an error.
   - `previous` is the same number of days just before `from`, cut at the first day; absent when the range starts at the first day (same rule as now).
   - `hours` is present when the range is exactly one local day, for **that** day (today it is only ever today). Check `hourOf` and the rows loop: rows must be limited to `to` as well as `from` (today the loop only skips days after today).
3. `UsageView` gains `range?: { from: string; to: string }`: the range actually shown after cutting, set for both forms when there are days. The app uses it to label things and to tell that the server understood `from`/`to`.
4. `GET /usage`: accepts `from=YYYY-MM-DD&to=YYYY-MM-DD` in place of `days`. Both must be real calendar dates and `from <= to`, else 400 with a plain message, in the same style as the existing `days` and `tz` checks. `days` keeps working unchanged. When both `days` and `from`/`to` are given, `from`/`to` wins.
5. Tests first (TDD): a range in the middle of the data (totals, days list, previous), a one-day range in the past with `hours`, cutting at first day and at today, an empty range, and the route's 400s. Run `bun test test/<the files>` and then the whole root suite: `bun test` (about 1,197 pass, 4 skip; one test is known to fail now and then — rerun once if a failure looks unrelated, and report it).

Commit: `blimpd: usage for a range of dates, not only the last N days`

## Task 2 — CLI

File: `src/usage/cli.ts` (+ its test).

- `blimpd usage --from 2026-12-01 --to 2026-12-10`. `--to` alone is an error; `--from` alone means up to today. `--days` stays. `--days` together with `--from` is an error. Update the `USAGE` line and the header line of the printed report so it names the range when dates were given (read how it prints today and keep the same voice).

Commit: `blimpd: blimpd usage --from and --to`

## Task 3 — Mac app: the Range control

Files: `app/src/lib/api.ts` (`usage`), `app/src/lib/usage.ts` (types, helpers + test), `app/src/components/UsageDialog.tsx`, `app/src/components/UsageChart.tsx` if labels need it, `app/src/styles/app.css` (usage section), and the usage e2e spec (`grep -ln "Usage" app/e2e/*.ts`).

1. The dialog's range state becomes one value: a preset or a custom pair of dates. Presets, in this order: **Today, Yesterday, 7 days, 30 days, This month, Last month, All, Custom**. Today, 7 days, 30 days and All keep using `days=` exactly as now (so an old server still serves them). Yesterday, This month, Last month and Custom use `from`/`to`, worked out from the Mac's local date. Put the date maths in `lib/usage.ts` as a pure function with unit tests (month ends, January → December of the year before).
2. **Custom** shows two date fields in the head next to the choice, "From" and "To" (native `<input type="date">`, labelled, styled to match the dialog in light and dark). They start as the range that was showing when Custom was chosen. `max` is today; `min` is `view.firstDay` when known. Picking a `from` after `to` (or the reverse) moves the other date to match, so the range is never backwards. The report loads when a date changes.
3. Eight options is too many for the raised-track `Choice` at the dialog's 840 px width next to "Show". Look at it in the browser and pick what reads best: a compact `<select>`-style menu for Range, or the track with the less-used presets behind a "More" menu. Keep the look quiet and in the dialog's existing style; no new colours. Check dark and light.
4. Wording that assumed "up to today":
   - the headline's comparison ("the 30 days before", "all of yesterday"): for a dates range say "the N days before" (or "the day before" for one day).
   - a one-day range that is not today shows the hourly chart (the server sends `hours`); its title and labels must not say "today".
   - show the range in words near the headline when it is a dates range, e.g. "Dec 1 – Dec 10" (one day: "Dec 9"), using the existing day-label helpers.
5. An old server ignores `from`/`to`: when a dates range was asked and the answer has no `range` field, show the existing "too old" style message ("blimpd on <name> is too old to pick dates. Update it (Server > Update Server…).") in place of wrong numbers.
6. Tests: unit tests for the date maths; extend the usage e2e to pick Yesterday and a Custom range and check the request made and what is shown. Run `cd app && bun test && bun run build && bun run e2e` (e2e takes about 4.5 minutes: 113 passed, 1 skipped before this work).

Commit: `App: the usage dialog picks a range of dates`

## Task 4 — docs

`docs/DESIGN.md` has a **Usage** paragraph (search "components/UsageDialog.tsx") and the server's usage API is described there or in `docs/superpowers/specs/2026-11-19-usage-design.md` ("API"). Update both for `from`/`to`, `range`, the presets and the CLI flags. If `docs/MAC-CHECKLIST.md` has a usage entry, add the range checks.

Commit: `Docs: usage by dates`

## Report back

- What changed, per task, with the commit ids.
- The exact test commands you ran and their pass/fail counts, copied from the output.
- A screenshot of the dialog with Custom chosen, dark and light, saved under `/tmp/claude-1000/-Users-mbeato-blimp/f8afc0ef-9d34-4196-96df-76cfbfa046d4/scratchpad/usage-range/` (take it with a temporary e2e spec you delete afterwards).
- Anything in this plan you did differently, and why. Stop and report if the usage e2e cannot fake dated data, or if the iOS app shares code you would have to change.
