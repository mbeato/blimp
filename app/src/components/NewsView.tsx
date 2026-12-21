import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { NewsCard, NewsChatMessage, NewsFeed, NewsMode } from "../lib/api";
import { errorText, type ServerLink } from "../lib/connection";
import { openWebLink, webUrl } from "../lib/links";
import { buildNewsTimeline, renderNewsMarkdown } from "../lib/newsTimeline";
import { Icon } from "./ChatIcons";
import "../styles/news.css";

const formatTime = (at: number) =>
  new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

const formatEdition = (at: number) =>
  new Date(at).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" });

const hostOf = (url: string) => {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
};

function formatInterestDelta(delta?: NewsChatMessage["interestsChanged"]): string {
  if (!delta) return "";
  return [
    ...delta.added.map((item) => `+${item}`),
    ...delta.removed.map((item) => `-${item}`),
  ].join(", ");
}

function NewsLink({
  href,
  className,
  onOpen,
  children,
}: {
  href: string;
  className?: string;
  onOpen: (url: string) => void;
  children: ReactNode;
}) {
  const safe = webUrl(href);
  if (!safe) return null;
  return (
    <a
      className={className}
      href={safe}
      target="_blank"
      rel="noopener noreferrer"
      onClick={(e) => {
        e.preventDefault();
        onOpen(safe);
      }}
    >
      {children}
    </a>
  );
}

function NewsCardItem({
  card,
  kept,
  busy,
  askDisabled,
  showAsk,
  showMarkRead,
  onSave,
  onRead,
  onAsk,
  onOpenUrl,
}: {
  card: NewsCard;
  kept: boolean;
  busy: boolean;
  askDisabled: boolean;
  showAsk: boolean;
  showMarkRead: boolean;
  onSave: (card: NewsCard, saved: boolean) => void;
  onRead?: (ids: string[]) => void;
  onAsk: (card: NewsCard) => void;
  onOpenUrl: (url: string) => void;
}) {
  const safeCardUrl = webUrl(card.url);
  const sourceLinks = card.sources.filter(
    (s) => s.thread && s.thread !== card.url && webUrl(s.thread),
  );
  const relatedLinks = (card.related ?? []).filter((r) => webUrl(r.url));

  return (
    <article className="news-card">
      <h4 className="news-card-title">
        {safeCardUrl ? (
          <NewsLink href={safeCardUrl} className="news-headline-link" onOpen={onOpenUrl}>
            {card.title}
          </NewsLink>
        ) : (
          <span>{card.title}</span>
        )}
      </h4>
      {card.summary && <p className="news-card-summary">{card.summary}</p>}
      {card.why && <p className="news-why">{card.why}</p>}
      <div className="news-actions">
        {safeCardUrl && (
          <NewsLink href={safeCardUrl} className="news-source-link" onOpen={onOpenUrl}>
            {hostOf(safeCardUrl)} ↗
          </NewsLink>
        )}
        {sourceLinks.map((s) => (
          <NewsLink
            key={`${s.name}-${s.thread}`}
            href={s.thread!}
            className="news-source-link"
            onOpen={onOpenUrl}
          >
            {s.name}
          </NewsLink>
        ))}
        {relatedLinks.map((r) => (
          <NewsLink key={r.url} href={r.url} className="news-source-link" onOpen={onOpenUrl}>
            {r.name}
          </NewsLink>
        ))}
        <span className="news-spacer" />
        {showAsk && (
          <button
            type="button"
            className="news-act-btn"
            disabled={askDisabled}
            onClick={() => onAsk(card)}
          >
            Ask
          </button>
        )}
        <button
          type="button"
          className={"news-act-btn" + (kept ? " saved" : "")}
          disabled={busy}
          onClick={() => onSave(card, !kept)}
        >
          {kept ? "Unsave" : "Save"}
        </button>
        {showMarkRead && onRead && (
          <button
            type="button"
            className="news-act-btn"
            disabled={busy}
            onClick={() => onRead([card.id])}
          >
            Mark read
          </button>
        )}
      </div>
    </article>
  );
}

export type NewsStreamProps = {
  feed: NewsFeed;
  savedView: boolean;
  busy: boolean;
  offline?: boolean;
  onEnableDigest: () => void;
  onSave: (card: NewsCard, saved: boolean) => void;
  onRead?: (ids: string[]) => void;
  onAsk: (card: NewsCard) => void;
  onRetry: (retryId: string) => void;
  onOpenUrl: (url: string) => void;
};

/** Pure renderer for the News chat stream, onboarding welcome, articles mode, and saved view. */
export function NewsStream({
  feed,
  savedView,
  busy,
  offline = false,
  onEnableDigest,
  onSave,
  onRead,
  onAsk,
  onRetry,
  onOpenUrl,
}: NewsStreamProps) {
  const actionDisabled = busy || offline;
  const savedIds = new Set(feed.saved.map((item) => item.id));
  const preparing = !!feed.digest && !feed.runs.Digest;

  if (!feed.on) {
    return (
      <div className="news-welcome">
        <h3>Get the highlights every hour</h3>
        <p>
          Claude picks up to five stories about major AI developments or your work. It uses your
          interests and recent project, channel and session names. Exa searches public posts and
          blogs with generic queries. Both use your connected accounts.
        </p>
        <button type="button" className="primary" disabled={actionDisabled} onClick={onEnableDigest}>
          Enable hourly digest
        </button>
      </div>
    );
  }

  if (savedView) {
    if (!feed.saved.length) {
      return <p className="news-empty">No saved stories yet.</p>;
    }
    return (
      <div className="news-saved-list">
        {feed.saved.map((card) => (
          <NewsCardItem
            key={card.id}
            card={card}
            kept
            busy={actionDisabled}
            askDisabled={offline}
            showAsk={!!feed.digest}
            showMarkRead={false}
            onSave={onSave}
            onAsk={onAsk}
            onOpenUrl={onOpenUrl}
          />
        ))}
      </div>
    );
  }

  if (!feed.digest) {
    return (
      <>
        <div className="news-welcome news-welcome-banner">
          <div>
            <strong>Get the highlights every hour</strong>
            <p>
              Claude picks up to five stories about major AI developments or your work. It uses your
              interests and recent project, channel and session names. Exa searches public posts and
              blogs with generic queries. Both use your connected accounts.
            </p>
          </div>
          <button type="button" className="primary" disabled={actionDisabled} onClick={onEnableDigest}>
            Enable hourly digest
          </button>
        </div>
        {!feed.cards.length ? (
          <p className="news-empty">You’re caught up.</p>
        ) : (
          <div className="news-saved-list">
            {feed.cards.map((card) => (
              <NewsCardItem
                key={card.id}
                card={card}
                kept={savedIds.has(card.id)}
                busy={actionDisabled}
                askDisabled={offline}
                showAsk={false}
                showMarkRead
                onSave={onSave}
                onRead={onRead}
                onAsk={onAsk}
                onOpenUrl={onOpenUrl}
              />
            ))}
          </div>
        )}
      </>
    );
  }

  const history = feed.history ?? feed.cards;
  const messages = feed.messages ?? [];
  const timeline = buildNewsTimeline(history, messages);
  const titleById = new Map<string, string>();
  for (const c of history) titleById.set(c.id, c.title);
  for (const c of feed.saved) titleById.set(c.id, c.title);
  for (const c of feed.cards) titleById.set(c.id, c.title);

  if (!timeline.length && !feed.replying) {
    return (
      <p className="news-empty">
        {preparing
          ? "Preparing your first digest…"
          : !feed.runs.Digest?.ok
            ? "The last digest failed. Check sources in Settings."
            : "You’re caught up."}
      </p>
    );
  }

  return (
    <div className="news-timeline">
      {timeline.map((item) => {
        if (item.kind === "edition") {
          return (
            <section
              key={`edition-${item.at}`}
              className="news-edition"
              aria-label={`Digest ${formatEdition(item.at)}`}
            >
              <header className="news-msg-meta">
                <span className="news-author">News</span>
                <time className="news-time">{formatEdition(item.at)}</time>
              </header>
              <div className="news-edition-cards">
                {item.cards.map((card) => (
                  <NewsCardItem
                    key={card.id}
                    card={card}
                    kept={savedIds.has(card.id)}
                    busy={actionDisabled}
                    askDisabled={offline}
                    showAsk
                    showMarkRead={false}
                    onSave={onSave}
                    onAsk={onAsk}
                    onOpenUrl={onOpenUrl}
                  />
                ))}
              </div>
            </section>
          );
        }

        const msg = item.message;
        if (msg.role === "user") {
          const quoteTitle = msg.cardTitle ?? (msg.cardId ? titleById.get(msg.cardId) : undefined);
          return (
            <div key={msg.id} className="news-msg news-msg-user">
              {quoteTitle && (
                <div className="news-quote-pill">
                  <span className="news-quote-pill-label">About</span>
                  <span>{quoteTitle}</span>
                </div>
              )}
              <div className="news-user-bubble">{msg.text}</div>
              <time className="news-time news-user-time">{formatTime(msg.at)}</time>
            </div>
          );
        }

        const deltaText = formatInterestDelta(msg.interestsChanged);
        const safeLinks = (msg.links ?? []).filter((l) => webUrl(l.url));
        return (
          <div key={msg.id} className="news-msg news-msg-assistant">
            <header className="news-msg-meta">
              <span className="news-author">News</span>
              <time className="news-time">{formatTime(msg.at)}</time>
            </header>
            {deltaText && (
              <div className="news-interest-delta">Updated interests: {deltaText}</div>
            )}
            {msg.text && (
              <div className="news-md">{renderNewsMarkdown(msg.text, onOpenUrl)}</div>
            )}
            {safeLinks.length > 0 && (
              <div className="news-msg-links">
                {safeLinks.map((link) => (
                  <NewsLink
                    key={`${link.name}-${link.url}`}
                    href={link.url}
                    className="news-link-chip"
                    onOpen={onOpenUrl}
                  >
                    {link.name} ↗
                  </NewsLink>
                ))}
              </div>
            )}
            {msg.error && (
              <div className="news-msg-error" role="alert">
                <span>{msg.error}</span>
                <button
                  type="button"
                  className="news-retry-btn"
                  disabled={actionDisabled}
                  onClick={() => onRetry(msg.id)}
                >
                  Retry
                </button>
              </div>
            )}
          </div>
        );
      })}
      {feed.replying && (
        <div className="news-msg news-msg-assistant news-thinking" role="status">
          <header className="news-msg-meta">
            <span className="news-author">News</span>
          </header>
          <div className="news-thinking-body">
            <span className="news-thinking-dots" aria-hidden>
              <i />
              <i />
              <i />
            </span>
            <span>Thinking…</span>
          </div>
        </div>
      )}
    </div>
  );
}

/** Full-window interactive News chat view opened from the WorkspaceRail newspaper icon. */
export function NewsView({ link }: { link: ServerLink }) {
  const connected = link.status === "connected" && !!link.api;
  const api = connected ? link.api : null;
  const [feed, setFeed] = useState<NewsFeed>();
  const [savedView, setSavedView] = useState(false);
  const [error, setError] = useState("");
  const [actionError, setActionError] = useState("");
  const [busy, setBusy] = useState(false);
  const [sending, setSending] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshNote, setRefreshNote] = useState("");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [visible, setVisible] = useState(
    () => typeof document === "undefined" || document.visibilityState === "visible",
  );
  const [draft, setDraft] = useState("");
  const [quoted, setQuoted] = useState<{ id: string; title: string } | null>(null);

  const markedSeenRef = useRef(new Set<string>());
  const reqSeqRef = useRef(0);
  const appliedSeqRef = useRef(0);
  const scrollRef = useRef<HTMLDivElement>(null);
  const nearBottomRef = useRef(true);
  const didInitialScrollRef = useRef(false);
  const prevItemCountRef = useRef(0);
  const prevLastMsgIdRef = useRef("");
  const prevReplyingRef = useRef(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const settingsRef = useRef<HTMLDivElement>(null);

  const fastPoll = sending || !!feed?.replying;

  const applyFeed = (data: NewsFeed, seq: number) => {
    if (seq < appliedSeqRef.current) return;
    appliedSeqRef.current = seq;
    setFeed(data);
    setError("");
  };

  useEffect(() => {
    markedSeenRef.current.clear();
    didInitialScrollRef.current = false;
    prevItemCountRef.current = 0;
    prevLastMsgIdRef.current = "";
    prevReplyingRef.current = false;
  }, [link.key]);

  useEffect(() => {
    if (!api) return;
    let live = true;
    const load = () => {
      const seq = ++reqSeqRef.current;
      return api.news().then(
        (data) => {
          if (live) applyFeed(data, seq);
        },
        (e) => {
          if (live && seq >= appliedSeqRef.current) setError(errorText(e));
        },
      );
    };
    void load();
    const timer = setInterval(load, fastPoll ? 3000 : 15000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [api, link.newsUnseen, fastPoll]);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVis = () => setVisible(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, []);

  // Auto-mark unseen digest cards read when News is visible in chat mode without removing editions from scrollback.
  // Only auto-mark when the server supplies persistent `history` (older blimpd versions only return unread `cards`).
  useEffect(() => {
    if (!api || !visible || !feed?.on || !feed.digest || !Array.isArray(feed.history) || savedView || !feed.cards.length) return;
    const unseenIds = feed.cards
      .map((card) => card.id)
      .filter((id) => !markedSeenRef.current.has(id));
    if (!unseenIds.length) return;
    for (const id of unseenIds) markedSeenRef.current.add(id);
    api.readNews(unseenIds).catch(() => {
      for (const id of unseenIds) markedSeenRef.current.delete(id);
    });
  }, [api, visible, feed?.on, feed?.digest, feed?.history, feed?.cards, savedView]);

  // Auto-scroll to bottom on first load and when new items or finished replies arrive while within 120px of bottom.
  const messages = feed?.on && feed.digest ? (feed.messages ?? []) : [];
  const lastMsgId = messages[messages.length - 1]?.id ?? "";
  const isReplying = !!feed?.replying;
  const timelineCount =
    feed?.on && feed.digest
      ? buildNewsTimeline(feed.history ?? feed.cards, messages).length + (isReplying ? 1 : 0)
      : 0;
  useLayoutEffect(() => {
    if (!feed?.on || !feed.digest || savedView) return;
    const el = scrollRef.current;
    if (!el) return;
    const grew = timelineCount > prevItemCountRef.current;
    const newMsg = lastMsgId !== "" && lastMsgId !== prevLastMsgIdRef.current;
    const replyFinished = prevReplyingRef.current && !isReplying;
    if (!didInitialScrollRef.current) {
      el.scrollTop = el.scrollHeight;
      didInitialScrollRef.current = true;
      nearBottomRef.current = true;
    } else if ((grew || newMsg || replyFinished) && nearBottomRef.current) {
      el.scrollTop = el.scrollHeight;
    }
    prevItemCountRef.current = timelineCount;
    prevLastMsgIdRef.current = lastMsgId;
    prevReplyingRef.current = isReplying;
  }, [feed?.on, feed?.digest, savedView, timelineCount, lastMsgId, isReplying]);

  useEffect(() => {
    if (!refreshNote) return;
    const t = setTimeout(() => setRefreshNote(""), 4000);
    return () => clearTimeout(t);
  }, [refreshNote]);

  useEffect(() => {
    if (!settingsOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (settingsRef.current && !settingsRef.current.contains(e.target as Node)) {
        setSettingsOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setSettingsOpen(false);
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [settingsOpen]);

  const resizeComposer = () => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  };

  async function runAction(action: () => Promise<void>) {
    setActionError("");
    setBusy(true);
    try {
      await action();
    } catch (e) {
      setActionError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  const reloadFeed = async () => {
    if (!api) return;
    const seq = ++reqSeqRef.current;
    const data = await api.news();
    applyFeed(data, seq);
  };

  const setMode = (mode: NewsMode) =>
    runAction(async () => {
      if (!api) return;
      const data = await api.news(mode);
      applyFeed(data, ++reqSeqRef.current);
      setSavedView(false);
      if (mode !== "digest") setQuoted(null);
      if (mode === "off") setSettingsOpen(false);
    });

  const handleSave = (card: NewsCard, saved: boolean) =>
    runAction(async () => {
      if (!api) return;
      await api.saveNews(card.id, saved);
      await reloadFeed();
    });

  const handleRead = (ids: string[]) =>
    runAction(async () => {
      if (!api) return;
      await api.readNews(ids);
      await reloadFeed();
    });

  const handleRemoveInterest = (index: number) =>
    runAction(async () => {
      if (!api || !feed) return;
      const next = (feed.interests ?? []).filter((_, i) => i !== index);
      const data = await api.setNewsInterests(next);
      applyFeed(data, ++reqSeqRef.current);
    });

  const handleRefresh = async () => {
    if (!api || refreshing) return;
    setActionError("");
    setRefreshing(true);
    try {
      const res = await api.refreshNews();
      applyFeed(res.feed, ++reqSeqRef.current);
      setRefreshNote(
        res.started
          ? "Checking for new stories…"
          : "Recently checked — try again in a few minutes.",
      );
    } catch (e) {
      setActionError(errorText(e));
    } finally {
      setRefreshing(false);
    }
  };

  const handleAsk = (card: NewsCard) => {
    if (!connected) return;
    setQuoted({ id: card.id, title: card.title });
    if (savedView) setSavedView(false);
    requestAnimationFrame(() => textareaRef.current?.focus());
  };

  const handleRetry = async (retryId: string) => {
    if (!api || sending || feed?.replying) return;
    setActionError("");
    setSending(true);
    try {
      const data = await api.retryNewsChat(retryId);
      applyFeed(data, ++reqSeqRef.current);
    } catch (e) {
      setActionError(errorText(e));
    } finally {
      setSending(false);
    }
  };

  const handleSend = async () => {
    const text = draft.trim();
    if (!api || !feed?.on || !feed.digest || !text || sending || feed.replying) return;
    const prevDraft = draft;
    const prevQuoted = quoted;
    setActionError("");
    setDraft("");
    setQuoted(null);
    if (textareaRef.current) textareaRef.current.style.height = "auto";
    setSending(true);
    nearBottomRef.current = true;
    try {
      const data = await api.chatNews(text, prevQuoted?.id);
      applyFeed(data, ++reqSeqRef.current);
    } catch (e) {
      setActionError(errorText(e));
      setDraft((cur) => cur || prevDraft);
      setQuoted((cur) => cur ?? prevQuoted);
      requestAnimationFrame(resizeComposer);
    } finally {
      setSending(false);
    }
  };

  const runs = Object.entries(feed?.runs ?? {});
  const failedRuns = runs.filter(([, run]) => !run.ok).length;
  const interests = feed?.interests ?? [];
  const composerDisabled = !connected || !feed?.on || !feed.digest || sending || !!feed.replying;
  const canSend = !composerDisabled && draft.trim().length > 0;
  const showComposer = !!feed?.on && !!feed.digest && !savedView;

  return (
    <section className="news-view" aria-label="News">
      <header className="news-head">
        <div className="news-head-title">
          <h2>
            News <small>· {link.name}</small>
          </h2>
          {refreshNote && (
            <span className="news-refresh-note" role="status">
              {refreshNote}
            </span>
          )}
        </div>
        <div className="news-head-controls">
          {feed?.on && (
            <>
              <div className="news-tabs" role="group" aria-label="News view">
                <button
                  type="button"
                  className="news-tab-btn"
                  aria-pressed={!savedView}
                  onClick={() => setSavedView(false)}
                >
                  {feed.digest ? "Chat" : "Articles"}
                </button>
                <button
                  type="button"
                  className="news-tab-btn"
                  aria-pressed={savedView}
                  onClick={() => setSavedView(true)}
                >
                  Saved ({feed.saved.length})
                </button>
              </div>
              <button
                type="button"
                className="news-head-btn"
                disabled={busy || refreshing || !connected}
                onClick={() => void handleRefresh()}
              >
                {refreshing ? "Checking…" : "Refresh"}
              </button>
            </>
          )}
          {feed && (
            <div className="news-settings-anchor" ref={settingsRef}>
              <button
                type="button"
                className="news-head-btn"
                aria-expanded={settingsOpen}
                aria-haspopup="dialog"
                onClick={() => setSettingsOpen((v) => !v)}
              >
                Settings
              </button>
              {settingsOpen && (
                <div className="news-settings-pop" role="dialog" aria-label="News settings">
                  <div className="news-pop-section">
                    <div className="news-pop-label">Mode</div>
                    <div className="news-mode-group">
                      <button
                        type="button"
                        className="news-mode-btn"
                        aria-pressed={feed.on && !!feed.digest}
                        disabled={busy || refreshing || !connected}
                        onClick={() => void setMode("digest")}
                      >
                        Hourly digest
                      </button>
                      <button
                        type="button"
                        className="news-mode-btn"
                        aria-pressed={feed.on && !feed.digest}
                        disabled={busy || refreshing || !connected}
                        onClick={() => void setMode("articles")}
                      >
                        Articles
                      </button>
                      <button
                        type="button"
                        className="news-mode-btn news-mode-off"
                        aria-pressed={!feed.on}
                        disabled={busy || refreshing || !connected}
                        onClick={() => void setMode("off")}
                      >
                        Turn off News
                      </button>
                    </div>
                  </div>
                  <div className="news-pop-section">
                    <div className="news-pop-label">Interests</div>
                    {interests.length > 0 ? (
                      <div className="news-chips">
                        {interests.map((item, i) => (
                          <span key={item} className="news-chip">
                            <span>{item}</span>
                            <button
                              type="button"
                              aria-label={`Remove interest ${item}`}
                              disabled={busy || refreshing || sending || !!feed.replying || !connected}
                              onClick={() => void handleRemoveInterest(i)}
                            >
                              ×
                            </button>
                          </span>
                        ))}
                      </div>
                    ) : (
                      <p className="news-pop-empty">
                        Tell News in chat what you want more or less of.
                      </p>
                    )}
                  </div>
                  <div className="news-pop-section">
                    <details className="news-sources-details">
                      <summary>
                        Sources{failedRuns ? ` · ${failedRuns} unavailable` : ""}
                      </summary>
                      <div className="news-sources-list">
                        {runs.length === 0 ? (
                          <div className="news-source-row">No source checks yet.</div>
                        ) : (
                          runs.map(([name, run]) => (
                            <div key={name} className={"news-source-row" + (!run.ok ? " fail" : "")}>
                              {name} ·{" "}
                              {run.ok
                                ? run.count === undefined
                                  ? "Checked"
                                  : `${run.count} results`
                                : run.reason}{" "}
                              · {formatTime(run.at)}
                            </div>
                          ))
                        )}
                      </div>
                    </details>
                    {feed.next > 0 && (
                      <div className="news-next-check">
                        Next check around {formatTime(feed.next)}
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </header>

      <div
        className="news-scroll"
        ref={scrollRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          nearBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 120;
        }}
      >
        <div className="news-column">
          {!connected || error ? (
            <p className="news-alert" role="alert">
              {!connected ? "Server disconnected." : error}
            </p>
          ) : (
            !feed && <p className="news-empty">Loading news…</p>
          )}
          {actionError && (
            <p className="news-alert" role="alert">
              {actionError}
            </p>
          )}
          {feed && (
            <NewsStream
              feed={feed}
              savedView={savedView}
              busy={busy || sending}
              offline={!connected}
              onEnableDigest={() => void setMode("digest")}
              onSave={(card, saved) => void handleSave(card, saved)}
              onRead={(ids) => void handleRead(ids)}
              onAsk={handleAsk}
              onRetry={(retryId) => void handleRetry(retryId)}
              onOpenUrl={(url) => openWebLink(url)}
            />
          )}
        </div>
      </div>

      {showComposer && (
        <div className="news-composer-dock">
          <div className="news-column">
            {quoted && (
              <div className="news-composer-quote">
                <span className="news-composer-quote-text">
                  <strong>Asking about:</strong> {quoted.title}
                </span>
                <button
                  type="button"
                  aria-label="Remove quoted story"
                  disabled={!connected}
                  onClick={() => setQuoted(null)}
                >
                  ×
                </button>
              </div>
            )}
            <div className="ch-composer-box news-composer-box">
              <textarea
                ref={textareaRef}
                className="ch-composer-textarea news-composer-textarea"
                rows={1}
                placeholder="Ask about a story or tune your interests…"
                value={draft}
                disabled={composerDisabled}
                onChange={(e) => {
                  setDraft(e.target.value);
                  resizeComposer();
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    void handleSend();
                  }
                }}
              />
              <div className="ch-composer-foot">
                <span className="ch-composer-hint">Enter to send · Shift+Enter for new line</span>
                <button
                  type="button"
                  className="ch-composer-send"
                  aria-label="Send message"
                  disabled={!canSend}
                  onClick={() => void handleSend()}
                >
                  <Icon name="up" />
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
