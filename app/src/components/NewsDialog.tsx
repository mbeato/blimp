import { useEffect, useState } from "react";
import type { NewsFeed, NewsMode } from "../lib/api";
import { errorText, type ServerLink } from "../lib/connection";
import { openWebLink, webUrl } from "../lib/links";
import { Dialog, DialogClose } from "./Dialog";
import "../styles/news.css";

const time = (at: number) => new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
const edition = (at: number) => new Date(at).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" });

export function NewsDialog({ link, onClose }: { link: ServerLink; onClose: () => void }) {
  const api = link.api;
  const [feed, setFeed] = useState<NewsFeed>();
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState("");
  const [actionError, setActionError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!api || busy) return;
    let live = true;
    const load = () => api.news().then(
      data => { if (live) { setFeed(data); setError(""); } },
      e => { if (live) setError(errorText(e)); },
    );
    void load();
    const timer = setInterval(load, 15000);
    return () => { live = false; clearInterval(timer); };
  }, [api, busy, link.newsUnseen]);

  async function change(action: () => Promise<unknown>) {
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

  const mode = (value: NewsMode) => change(async () => {
    const data = await api!.news(value);
    setSaved(false);
    setFeed(data);
  });
  const cards = feed && (saved ? feed.saved : feed.cards);
  const runs = Object.entries(feed?.runs ?? {});
  const failed = runs.filter(([, run]) => !run.ok).length;
  const preparing = feed?.digest && !feed.runs.Digest;

  return (
    <Dialog className="news" ariaLabel="News" onClose={onClose}>
      <div className="dialog-head">
        <h2>News <small>· {link.name}</small></h2>
        {feed?.on && <>
          <button aria-pressed={!saved} onClick={() => setSaved(false)}>{feed.digest ? "Hourly digest" : "Articles"}</button>
          <button aria-pressed={saved} onClick={() => setSaved(true)}>Saved ({feed.saved.length})</button>
        </>}
        <DialogClose label="Close news" onClose={onClose} />
      </div>
      <div className="news-body">
        {!api || error ? <p role="alert">{!api ? "Server disconnected." : error}</p> : !feed && <p>Loading news…</p>}
        {actionError && <p role="alert">{actionError}</p>}
        {feed && api && <>
          {!feed.digest && (!saved || !feed.on) && <div className="news-intro">
            <strong>Get the highlights every hour</strong>
            <p>Claude picks up to five stories about major AI developments or your work. It uses your interests and recent project, channel and session names.
              Exa searches public posts and blogs with generic queries. Both use your connected accounts.</p>
            <button className="primary" disabled={busy} onClick={() => mode("digest")}>Enable hourly digest</button>
          </div>}
          {feed.on && !cards?.length && <p className="news-empty">{saved ? "No saved stories yet." :
            preparing ? "Preparing your first digest…" : feed.digest && !feed.runs.Digest?.ok ? "The last digest failed. Check sources below." :
            "You’re caught up."}</p>}
          {cards?.map((card, i) => {
            const url = webUrl(card.url);
            const kept = feed.saved.some(item => item.id === card.id);
            return <article key={card.id}>
              {!saved && feed.digest && card.at !== cards[i-1]?.at && <h3>{edition(card.at)}</h3>}
              <h4><button onClick={() => openWebLink(card.url)}>{card.title}</button></h4>
              <p>{card.summary}</p>
              {card.why && <p className="news-why">{card.why}</p>}
              <div className="news-actions">
                {url && <button onClick={() => openWebLink(url)}>{new URL(url).hostname.replace(/^www\./, "")} ↗</button>}
                {card.sources.filter(s => s.thread && s.thread !== card.url).map(s =>
                  <button key={s.name} onClick={() => openWebLink(s.thread!)}>{s.name}</button>)}
                {card.related?.map(r => <button key={r.url} onClick={() => openWebLink(r.url)}>{r.name}</button>)}
                <span />
                <button disabled={busy} onClick={() => change(() => api.saveNews(card.id, !kept))}>{kept ? "Unsave" : "Save"}</button>
                {!saved && <button disabled={busy} onClick={() => change(() => api.readNews([card.id]))}>Mark read</button>}
              </div>
            </article>;
          })}
        </>}
      </div>
      {feed?.on && api && <footer>
        <details>
          <summary>Sources{failed ? ' · ' + failed + ' unavailable' : ''}</summary>
          {runs.map(([name, run]) => <div key={name}>{name} · {run.ok ? (run.count === undefined ? "Checked" : run.count + " results") : run.reason} · {time(run.at)}</div>)}
        </details>
        <div className="news-actions">
          {!saved && feed.digest && feed.cards.length > 1 && (
            <button disabled={busy} onClick={() => change(() => api.readNews(feed.cards.map(c => c.id)))}>Mark all read</button>
          )}
          {feed.next > 0 && <small>Next check around {time(feed.next)}</small>}
          <span />
          {feed.digest && <button disabled={busy} onClick={() => mode("articles")}>Switch to articles</button>}
          <button disabled={busy} onClick={() => mode("off")}>Turn off News</button>
        </div>
      </footer>}
    </Dialog>
  );
}
