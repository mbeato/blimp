import { useEffect, useRef, useState } from "react";
import type { Prompt } from "../lib/api";
import { answerBody, buttonsChange, buttonsState, failureWords, rowAnswer, rowTimes, stopBody, type RowTimes } from "../lib/answer";
import type { ServerLink } from "../lib/connection";
import { home, type HomeBotAlert, type HomeLine } from "../lib/home";
import { openWebLink } from "../lib/links";
import { relTime } from "../lib/time";
import { overlapLabel, overlapTooltip, prWords, shownPr } from "../lib/work";
import { Mark } from "./TerminalPane";

const OTHER_KEY = "blimp.homeOtherOpen";
const GROUPS = [
  ["needs", "Needs you"],
  ["done", "Finished, not read"],
  ["working", "Working"],
  ["limited", "Stopped by a limit"],
] as const;

// The prompt a row answers from Home: a waiting session's, when the row has buttons for it.
const rowPrompt = (l: HomeLine) => {
  const p = l.session.state === "waiting" ? l.session.prompt : undefined;
  return p && rowAnswer(p).kind !== "none" ? p : undefined;
};

// What became of an answer sent from a row, for the wait it was sent on ("<server>/<session>/<prompt.at>"): sent, its
// buttons stay off until the prompt changes or the session stops waiting; or why it wasn't, with the buttons back on.
type Sent = { failed?: string };

// Home's list (lib/home.ts): every running session on every connected server under its heading, and the rest folded
// under "N other" (the choice is kept on this computer). A click on a row opens its session, as ⌘K does; a waiting
// session's row answers what fits in a row (lib/answer.ts). Nothing running anywhere: nothing shown.
export function HomeList(props: {
  links: ServerLink[];
  shown: boolean;
  onPick: (link: ServerLink, name: string) => void;
  onPickChannel?: (link: ServerLink, workspace: string, channelId: string) => void;
  filterLine?: (line: HomeLine) => boolean;
  filterAlert?: (alert: HomeBotAlert) => boolean;
}) {
  const [, tick] = useState(0);
  const [sent, setSent] = useState<Record<string, Sent>>({});
  const [confirm, setConfirm] = useState("");
  const [otherOpen, setOtherOpen] = useState(() => {
    try {
      return localStorage.getItem(OTHER_KEY) === "open";
    } catch {
      return false;
    }
  });
  const times = useRef(new Map<string, RowTimes>());
  const now = Date.now();
  const rawList = home(props.links, now);
  const list = {
    needs: props.filterLine ? rawList.needs.filter(props.filterLine) : rawList.needs,
    done: props.filterLine ? rawList.done.filter(props.filterLine) : rawList.done,
    working: props.filterLine ? rawList.working.filter(props.filterLine) : rawList.working,
    limited: props.filterLine ? rawList.limited.filter(props.filterLine) : rawList.limited,
    other: props.filterLine ? rawList.other.filter(props.filterLine) : rawList.other,
    alerts: props.filterAlert ? rawList.alerts.filter(props.filterAlert) : rawList.alerts,
  };

  // The ages, at least once a minute while Home is in front.
  useEffect(() => {
    if (!props.shown) return;
    const t = setInterval(() => tick((n) => n + 1), 30_000);
    return () => clearInterval(t);
  }, [props.shown]);

  // Each Needs you row's times, by wait (lib/answer.ts rowTimes): when this Mac first saw it, when its buttons first
  // showed, when the row last moved. A wait no longer listed is let go.
  const waitKey = (l: HomeLine, p: Prompt) => `${l.id}/${p.at ?? ""}`;
  const listed = new Map<string, RowTimes>();
  const changes: number[] = [];
  list.needs.forEach((l, i) => {
    const p = rowPrompt(l);
    if (!p) return;
    const key = waitKey(l, p);
    const t = rowTimes(times.current.get(key), p, i, now);
    listed.set(key, t);
    const at = buttonsChange(p, t, now);
    if (at !== undefined) changes.push(at);
  });
  times.current = listed;

  // Again when a row's buttons show or turn on, while Home is in front.
  const next = changes.length ? Math.max(0, Math.min(...changes) - now) : undefined;
  useEffect(() => {
    if (!props.shown || next === undefined) return;
    const t = setTimeout(() => tick((n) => n + 1), next + 50);
    return () => clearTimeout(t);
  });

  const toggleOther = () =>
    setOtherOpen((o) => {
      try {
        localStorage.setItem(OTHER_KEY, o ? "closed" : "open");
      } catch {}
      return !o;
    });

  if (GROUPS.every(([k]) => !list[k].length) && !list.other.length && !list.alerts.length) return null;

  const linkOf = (l: HomeLine) => props.links.find((x) => x.key === l.server);
  const open = (l: HomeLine) => {
    const link = linkOf(l);
    if (link) props.onPick(link, l.name);
  };
  const send = (l: HomeLine, p: Prompt, body: ReturnType<typeof answerBody>) => {
    const key = waitKey(l, p);
    setConfirm("");
    setSent((s) => ({ ...s, [key]: {} }));
    const api = linkOf(l)?.api;
    (api ? api.answer(l.name, body) : Promise.reject(new Error("not connected"))).catch((e: unknown) =>
      setSent((s) => ({ ...s, [key]: { failed: failureWords(e instanceof Error ? e.message : String(e)) } })),
    );
  };

  const answers = (l: HomeLine) => {
    const p = rowPrompt(l);
    const key = p ? waitKey(l, p) : "";
    const t = times.current.get(key);
    const a = rowAnswer(p);
    if (!p || !t || a.kind === "none") return null;
    const drawn = buttonsState(p, t, now);
    if (drawn === "hidden") return null;
    const state = sent[key];
    const off = drawn === "off" || (!!state && !state.failed);
    const button = (label: string, onClick: () => void, focus = false) => (
      <button key={label} disabled={off} autoFocus={focus} aria-label={`${label}: ${l.title}`} onClick={onClick}>
        {label}
      </button>
    );
    let buttons;
    if (a.kind === "open") buttons = button(a.label, () => open(l));
    else if (a.kind === "chips") buttons = a.labels.map((label, i) => button(label, () => send(l, p, answerBody(p, i))));
    else if (a.kind === "trust") buttons = button("Trust folder", () => send(l, p, answerBody(p, a.yes)));
    else if (confirm === key)
      buttons = (
        <>
          <span className="home-confirm">Allow this?</span>
          {button("Yes, allow", () => send(l, p, answerBody(p, a.allow)))}
          {/* the keyboard's focus was on Allow, now gone: the safe choice gets it */}
          {button("Cancel", () => setConfirm(""), true)}
        </>
      );
    else
      buttons = (
        <>
          {button("Allow", () => (p.risky ? setConfirm(key) : send(l, p, answerBody(p, a.allow))))}
          {button("Deny", () => send(l, p, a.deny === undefined ? stopBody(p) : answerBody(p, a.deny)))}
        </>
      );
    return (
      <>
        <div className="home-answers">{buttons}</div>
        {state && <div className={state.failed ? "home-failed" : "home-sent"}>{state.failed ?? "Sent…"}</div>}
      </>
    );
  };

  const row = (l: HomeLine, group: string) => {
    const s = l.session;
    const pr = prWords(s.work);
    const prUrl = shownPr(s.work)?.url;
    const ov = overlapLabel(s.overlaps);
    const ovTip = overlapTooltip(s.overlaps);
    const input = s.state === "waiting" ? s.prompt?.input : undefined;
    const age = group === "limited" ? "" : relTime(group === "needs" || group === "working" ? l.since : l.activity, now);
    return (
      <div
        key={l.id}
        className="home-row"
        data-session={l.name}
        // A click anywhere on the row but its buttons and its answers opens the session (a click that misses an answer,
        // as a double click on a risky Allow, stays on Home); the title is the button for the keyboard.
        onClick={(e) => !(e.target as Element).closest("button, .home-answers, .home-sent, .home-failed") && open(l)}
      >
        <button className="home-open" title={`${l.title}\n${l.where}`} onClick={() => open(l)}>
          <Mark s={s} />
          <span className="home-title">{l.title}</span>
          <span className="home-where">{l.where}</span>
          {age && <span className="home-age">{age}</span>}
        </button>
        {(l.words || pr || ov) && (
          <div className="home-sub">
            {l.words && (
              <span className="home-words" title={l.words}>
                {l.words}
              </span>
            )}
            {pr && (
              <button className="home-pr link-button" title={pr} onClick={() => prUrl && openWebLink(prUrl)}>
                {pr}
              </button>
            )}
            {ov && (
              <span className={"overlap-pill" + (ov === "Conflict" ? " conflict" : "")} title={ovTip}>
                {ov}
              </span>
            )}
          </div>
        )}
        {input && (
          <div className={"home-input" + (s.prompt?.risky ? " risky" : "")} title={input}>
            {input}
          </div>
        )}
        {group === "needs" && answers(l)}
      </div>
    );
  };

  const openAlert = (a: (typeof list.alerts)[number]) => {
    const link = props.links.find((x) => x.key === a.server);
    if (link) props.onPickChannel?.(link, a.post.workspace, a.post.channelId);
  };

  return (
    <section className="home-list" aria-label="Sessions">
      {list.alerts.length > 0 && (
        <div className="home-group home-alerts" role="group" aria-label="Scheduled job alerts">
          <h2>
            Scheduled job alerts <span className="home-count">{list.alerts.length}</span>
          </h2>
          {list.alerts.map((a) => {
            const age = relTime(a.at, now);
            const isError = a.post.status === "error";
            return (
              <div
                key={a.id}
                className={`home-row home-alert-row ${isError ? "error" : "attention"}`}
                onClick={(e) => !(e.target as Element).closest("button") && openAlert(a)}
              >
                <button
                  type="button"
                  className="home-open"
                  title={`${a.title}\n${a.where}${a.line ? `\n${a.line}` : ""}`}
                  onClick={() => openAlert(a)}
                >
                  <span className={`ch-bot-badge home-bot-badge ${isError ? "error" : "attention"}`}>BOT</span>
                  <span className="home-title">{a.title}</span>
                  <span className="home-where">{a.where}</span>
                  {age && <span className="home-age">{age}</span>}
                </button>
                {a.line && (
                  <div className="home-sub">
                    <span className="home-words" title={a.line}>
                      {a.line}
                    </span>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
      {GROUPS.map(([key, label]) =>
        list[key].length ? (
          <div key={key} className={"home-group home-" + key} role="group" aria-label={label}>
            <h2>
              {label} <span className="home-count">{list[key].length}</span>
            </h2>
            {list[key].map((l) => row(l, key))}
          </div>
        ) : null,
      )}
      {list.other.length > 0 && (
        <div className="home-group home-other" role="group" aria-label="Other sessions">
          <button className="home-fold" aria-expanded={otherOpen} onClick={toggleOther}>
            <span className={"tree-twisty" + (otherOpen ? " open" : "")}>›</span>
            {list.other.length} other
          </button>
          {otherOpen && list.other.map((l) => row(l, "other"))}
        </div>
      )}
    </section>
  );
}
