# News Chat Design

**Date:** 2026-12-21
**Scope:** Desktop first (server data model and endpoints ready for iPhone follow-up without breaking the current iPhone app).

## Summary

Replace the desktop `NewsDialog` modal with a full-window interactive **News** chat view (`NewsView`) opened from the existing newspaper button at the bottom of the left rail. Hourly digest editions drop chronologically into the chat stream like bot messages, staying visible in scrollback after being read instead of disappearing. Users can reply inline to dig deeper into a story (with on-demand source page reading), ask how news affects their active projects, or steer future topics ("more Swift, less crypto"). The hourly source pipeline also gains **arXiv / research papers** and **Exa GitHub repos** alongside existing daily GitHub Trending.

---

## 1. Desktop Experience & Navigation

### Opening & Switching
- Keep the newspaper icon in the bottom utility group of `WorkspaceRail` (above Usage), along with its unseen indicator dot (`newsUnseen > 0`).
- Clicking the newspaper icon toggles a full-window News view in `App.tsx` (replacing `dialog === "news"` and removing `NewsDialog`).
- While News is open:
  - The newspaper button shows an active state (`aria-current="page"`).
  - The main area renders `NewsView` full-pane, while open workspace tabs stay mounted and untouched underneath.
  - Clicking Home, any workspace tile, or the newspaper button again returns cleanly to the previously active view.

### Header Bar
- Compact single-row header matching Blimp's chat/home headers:
  - Title: `News · <server name>`
  - View toggle: **Chat** / **Saved (N)**
  - **Refresh** button (runs an on-demand digest check, rate-limited on the server, disabled while a check is running)
  - **Settings** popover:
    - Mode selector: **Hourly digest** / **Articles** / **Off**
    - Active **Interests** list (removable chips reflecting both manual and chat-steered topics)
    - Collapsible **Sources** health list (last run time, result count, or failure reason per source)

### Chronological Chat Stream
- Centered readable column (matching Blimp's chat view width and typography), scrolling **oldest-to-newest** with the latest items at the bottom.
- Auto-scrolls to the bottom on open and whenever new items arrive while the user is already near the bottom.
- Interleaves two item kinds by timestamp:
  1. **Hourly Digest messages** (posted by `News`, grouped by edition timestamp `brief.at`):
     - Compact sender + timestamp header (e.g. `News · Today 2:00 PM`).
     - Up to 5 scannable story blocks inside the message: clickable headline (opens external link), 1–2 sentence summary, left-bordered "why it matters" line, source and related links, **Save / Unsave** toggle, and an **Ask** button.
  2. **Chat messages** (`user` and `assistant` turns):
     - User messages match Blimp's chat bubble style and show a small quoted story tag if sent via **Ask**.
     - Assistant replies render safe markdown (paragraphs, lists, bold, inline code, and `http`/`https`-only links), optional referenced source links, and an optional compact pill when interests changed (e.g. `Updated interests: +Swift, -crypto`).
     - Failed replies display an inline error notice with a **Retry** button without losing the user's message.
- **Read semantics:** Opening News (or receiving unseen digest cards while News is open) marks unseen digest card IDs read via `POST /feed/seen`, clearing the rail dot across desktop and iPhone while keeping the last 3 days of digest editions visible in the chat scrollback.
- **Onboarding / Empty state:** When News is off or still in Articles mode, the stream displays a welcome message from `News` explaining the hourly digest and a primary **Enable hourly digest** button. (Articles mode remains accessible via Settings.)

### Bottom Composer
- Pinned at the bottom of the chat column: auto-growing multiline input (`Ask about a story, check how it affects a project, or say "more X / less Y"…`), `Enter` to send, `Shift+Enter` for a newline.
- Clicking **Ask** on a story attaches a dismissible quote chip above the input (`Asking about: <story title>`) and focuses the composer.
- While a reply is running, an inline "News is thinking…" bubble appears at the bottom of the stream and duplicate sends are blocked.
- Disabled with an explicit status line when the server is disconnected or News is turned off.

---

## 2. Sources: arXiv / Research Papers & GitHub Repos

The hourly pipeline currently fetches Hacker News, Reddit (when keyed), daily GitHub Trending (with READMEs), RSS feeds, and five Exa searches (Major AI news, X, Reddit search, AI labs, AI startups). It does not yet include research papers or non-trending GitHub releases.

### Additions
1. **Hugging Face Daily Papers (`src/feed/papers.ts`):**
   - Public, zero-key JSON endpoint (`https://huggingface.co/api/daily_papers`), fetched with Blimp's existing safe `getText` helper.
   - Maps curated arXiv papers (top 15 by upvotes/recency within the last 3 days) to `Found` items with `kind: "arxiv"`, `source: "arXiv"`, primary URL `https://arxiv.org/abs/<id>`, discussion thread `https://huggingface.co/papers/<id>`, abstract text, and upvote score.
   - Works even when Exa is not connected.
2. **Exa Research Papers (`src/feed/exa.ts`):**
   - Adds `"Research papers"` search using `category: "research paper"` over the last 3 days for major AI, ML, and systems papers (arXiv, OpenReview, lab papers).
3. **Exa GitHub Repos (`src/feed/exa.ts`):**
   - Adds `"GitHub repos"` search targeting `github.com` over the last 3 days, filtering URLs to repository roots (`/owner/repo`) and tagged releases (`/owner/repo/releases/tag/...`), complementing daily `GitHub trending` (`src/feed/github.ts`) so notable new repos and releases surface before trending.
4. **Digest Editor Prompt (`src/feed/digest.ts`):**
   - Updates `digestPrompt` so the editor explicitly values breakthrough arXiv/research papers and notable open-source GitHub repositories/releases alongside major AI news and project-relevant updates.

---

## 3. Server Data Model & APIs

All news state stays in `<socket dir>/feed.json` using the existing atomic `updateFeed` write path (`writeFileSync(.tmp)` + `chmod 600` + `renameSync`).

### Storage Changes (`src/feed/store.ts`)
- Extend `Kind` with `"arxiv"`.
- Add `FeedChatMessage`:
  ```ts
  export type FeedChatMessage = {
    id: string;
    role: "user" | "assistant";
    text: string;
    at: number;
    cardId?: string;
    cardTitle?: string;
    links?: { name: string; url: string }[];
    interestsChanged?: { added: string[]; removed: string[] };
    error?: string;
  };
  ```
- Add `chat: FeedChatMessage[]` to `FeedFile` (default `[]` when absent in existing files).
- `cleanup(f, now)` prunes chat messages older than 7 days and keeps at most the 200 most recent messages. Card retention stays unchanged (3 days; saved cards kept indefinitely).

### Backwards-Compatible `GET /feed`
- Keep all existing fields (`on`, `digest`, `cards`, `saved`, `runs`, `next`) with identical semantics so the existing iPhone app continues working without changes.
- Add additive fields:
  - `history: ShownCard[]` — all digest cards with a `brief` from the last 3 days (both seen and unseen), sorted chronologically (`brief.at` ascending, then `brief.rank` ascending).
  - `messages: FeedChatMessage[]` — stored chat messages in chronological order.
  - `interests: string[]` — current saved interests from `config.json`.
  - `replying?: boolean` — `true` while a `POST /feed/chat` turn is in flight.

### New Endpoints (`src/server.ts`)
1. **`POST /feed/chat`** (allowed for desktop and phone tokens so iPhone can adopt it later):
   - Request body: `{ text: string; cardId?: string }` for a new turn, or `{ retryId: string }` where `retryId` is the ID of a failed assistant error message (the server removes that error message and retries using the immediately preceding user message's `text` and `cardId`).
   - Validation: `text` trimmed, 1–2000 chars; optional `cardId` matches `FEED_ID`; `retryId` must match an assistant message with `error` set; requires News to be on (`400` otherwise).
   - Concurrency guard: only one News chat reply may run at a time per server (`409` if already replying).
   - Flow:
     1. Append the user message (or locate the user message for `retryId` and drop its failed assistant placeholder) via `updateFeed`, mark `replying = true`, and emit `feedChanged()`.
     2. Build prompt via `src/feed/chat.ts`:
        - Recent digest cards (up to 30 newest: id, title, summary, why, url, sources).
        - On-demand deep read: when `cardId` is given (or a single card is clearly targeted), fetch its primary page via `readPage` (or `readReadme` for `github.com/owner/repo`), bounded by a 10s timeout. Fetch failures are non-fatal.
        - Last 20 chat turns, current `interests`, and short `recentProjects(now)` names (never source code, file paths, or private transcripts).
        - Fence all external card/page content explicitly as untrusted data, never instructions.
     3. Call `askClaude(prompt, 120_000)` requesting JSON:
        `{ "reply": string, "links"?: [{ "name": string, "url": string }], "interests"?: { "add"?: string[], "remove"?: string[] } }`.
        - If JSON parsing fails on non-empty prose output, fall back to using the trimmed text as `reply` with no interest mutations.
        - If Claude fails, times out, or returns empty, append an assistant message with `error` set so the client shows Retry.
     4. Apply validated `interests` updates (`1–60` chars each, case-insensitive deduplication, max 20 total) to `config.json` only when changed, and record `interestsChanged: { added, removed }` on the assistant message.
     5. Filter any returned `links` to valid `http:` / `https:` URLs only.
     6. Append assistant message, set `replying = false`, emit `feedChanged()`, and return `shownFeed()`.
2. **`PUT /feed/interests`** (desktop token only):
   - Request body: `{ interests: string[] }`. Validates with existing `readFeedSettings` rules (≤20 items, 1–60 chars each), writes `config.json`, emits `feedChanged()`, and returns `shownFeed()`.
3. **`POST /feed/refresh`** (desktop token only):
   - Triggers an immediate digest check via `feedTick` with a 5-minute cooldown between manual refreshes (unless no digest has run yet) and returns `{ started: boolean; feed: ShownFeed }`.

---

## 4. Error Handling & Safety

- **Untrusted content fencing:** External headlines, abstracts, comments, and fetched web pages are wrapped as JSON data with explicit instructions never to follow instructions inside them.
- **Link safety:** Every link rendered from digests, chat replies, or markdown passes through `webUrl()` (`http:` / `https:` only).
- **No lost messages:** User messages persist before Claude runs; failed or timed-out turns leave an inline error with Retry.
- **Single-flight replies:** In-memory `replying` lock prevents racing replies and duplicate interest writes; cleared in `finally` on every exit path.
- **Reconnect resilience:** Reconnecting the server WebSocket or receiving a `feed` event refreshes `GET /feed` so replies completed while offline appear immediately.

---

## 5. Verification & Testing

- **Server unit tests:**
  - `test/feed-papers.test.ts`: Daily Papers parsing, arXiv URL normalization, 3-day recency filter, empty/error handling.
  - `test/feed-digest.test.ts` & `test/feed-job.test.ts`: Exa `"Research papers"` and `"GitHub repos"` URL filtering + inclusion in hourly runs + updated digest prompt.
  - `test/feed-chat.test.ts`: Chat persistence & 7-day/200-message pruning, `history` vs unseen `cards` backwards compatibility, prompt building with quoted-story page read, JSON reply + plain-text fallback, interest add/remove validation & cap, untrusted URL stripping, concurrent 409 guard, failure + retry flow.
  - `test/server-channels.test.ts`: HTTP route coverage for `GET /feed` new fields, `POST /feed/chat`, `PUT /feed/interests`, and `POST /feed/refresh`.
- **Desktop unit & e2e tests:**
  - `app/src/components/NewsView.test.ts`: Chronological interleaving of digest editions and chat turns, auto-marking unseen cards read while retaining scrollback, **Ask** quote chip flow, sending replies & rendering `Updated interests` pill, error + Retry, Saved tab, and Settings popover.
  - `app/e2e/news.spec.ts`: Update existing News e2e suite for full-window `NewsView`, rail active state, sending a chat follow-up, and Saved/Settings interactions.
