import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Session } from "../lib/api";
import { ChatClient, initial, type ChatState } from "../lib/chat";
import type { ServerLink } from "../lib/connection";
import { useSettings } from "../lib/settings";
import { baseName } from "../lib/files";
import { pastedImages, pickFiles, type Item } from "../lib/transfers";
import { activity, pendingTools, rows, type Row } from "../lib/chatrows";
import { agentName, chatPrompt, isQueued } from "../lib/chatview";
import { dayLabel, newMessages, sameDay } from "../lib/chatdoc";
import { sessionTitle } from "../lib/sessions";
import { ChatActivity, ChatJobs } from "./ChatActivity";
import { ChatMessageView, LinksContext, StepsRow, type ChatLinks, type Mark } from "./ChatMessageView";
import { Icon } from "./ChatIcons";
import { PromptCard } from "./PromptCard";

// How near the end (px) still counts as reading the latest: the list then follows new messages.
const NEAR_END = 24;
// blimpd takes at most this many files on one message (docs/DESIGN.md, Chat).
const MAX_FILES = 10;

// A session's conversation as chat (lib/chat.ts), drawn over its terminal, which stays mounted under it
// (TerminalPane). The socket is open only while the chat is the view on screen (visible).
// drops: where the pane sends files let go on this split; set only while the chat is on screen, so in the
// terminal view they're typed into the terminal as before. pastes: the same for text pasted into the session from
// elsewhere (Send Path to Session, a browser tab's Send to session): it goes in the message box, unsent.
// sessions: the app's session list beside it, whose names in the chat are chips; onOpenSession: a chip's click, the
// list row's own (TerminalPane's showHere).
export function ChatView(props: {
  link: ServerLink;
  session: Session;
  visible: boolean;
  focused: boolean;
  onTerminal: () => void;
  onOpenVisual: (id: string, title: string) => void;
  upload: (items: Item[]) => Promise<string[]>;
  drops: Map<string, (items: Item[]) => void>;
  pastes: Map<string, (text: string) => void>;
  sessions: Session[];
  onOpenSession: (name: string) => void;
}) {
  const { session } = props;
  // The chat's text follows the terminal's size, one step bigger: at the same size its letters look smaller than the terminal's.
  const { terminalFontSize } = useSettings();
  const [state, setState] = useState<ChatState>(initial);
  const client = useRef<ChatClient | null>(null);
  const linkRef = useRef(props.link);
  linkRef.current = props.link;

  // The queued messages Edit took back (lib/chat.ts unqueue) go in the message box: set below, once the box is.
  const unqueued = useRef<(text: string) => void>(() => {});
  useEffect(() => {
    if (!props.visible) return;
    const c = new ChatClient(() => linkRef.current.api?.chatUrl(session.name) ?? null, setState, { onUnqueued: (t) => unqueued.current(t) });
    client.current = c;
    setState(c.state);
    return () => {
      c.close();
      if (client.current === c) client.current = null;
    };
  }, [props.visible, session.name]);

  // Follows the end while you're there; scrolled up, it stays put and Latest brings you back.
  const scroller = useRef<HTMLDivElement>(null);
  const items = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const [away, setAway] = useState(false);
  // How many messages there were when you scrolled up: Jump to latest counts the ones after.
  const [awayAt, setAwayAt] = useState(0);
  const count = useRef(0);
  count.current = state.messages.length;
  const toEnd = () => {
    const el = scroller.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
      look();
    }
  };
  // Where the list was, and how tall it and its text were, when last looked at (after a change of height, or a scroll).
  const last = useRef({ top: 0, height: 0, view: 0 });
  const look = () => {
    const el = scroller.current!;
    last.current = { top: el.scrollTop, height: el.scrollHeight, view: el.clientHeight };
  };
  useLayoutEffect(() => {
    // Anything that changes the height (a new message, Markdown that's ready, the box growing) keeps the end in view.
    const ro = new ResizeObserver(() => {
      if (stick.current) toEnd();
      look();
    });
    ro.observe(scroller.current!);
    ro.observe(items.current!);
    return () => ro.disconnect();
  }, []);
  const onScroll = () => {
    const el = scroller.current!;
    // A hidden list has no height: that isn't scrolling up.
    if (!el.clientHeight) return;
    const was = stick.current;
    const top = el.scrollTop;
    const left = el.scrollHeight - top - el.clientHeight;
    // Only your own scroll lets go of the end or takes it back: up, by any amount, lets go; down to near the end
    // takes it back. A scroll is yours only if nothing changed height with it. Text that changes height (Markdown
    // that's ready) moves the list too, and in WebKit, which has no scroll anchoring and sends the scroll's event
    // before the list is measured again, text that shrank and then grew looks just like a scroll up: a chat opened
    // again stopped half way up. Then the list is measured next, and goes back to the end.
    const sized = el.scrollHeight !== last.current.height || el.clientHeight !== last.current.view;
    if (top < last.current.top && left > 1 && !sized) stick.current = false;
    else if (left <= 1 || (top > last.current.top && left <= NEAR_END)) stick.current = true;
    look();
    if (was && !stick.current) setAwayAt(count.current);
    setAway(!stick.current);
  };

  // The session chips: the list's names, marks and titles, re-made only when one of them changes.
  const openSession = useRef(props.onOpenSession);
  openSession.current = props.onOpenSession;
  const markOf = (s: Session): Mark => (s.state === "waiting" ? "waiting" : s.unread ? "unread" : s.state === "working" ? "working" : "idle");
  const linkKey = props.sessions.map((s) => `${s.name}:${markOf(s)}:${sessionTitle(s)}`).join("\n");
  const links = useMemo<ChatLinks>(() => {
    const marks = new Map(props.sessions.map((s) => [s.name, markOf(s)]));
    const titles = new Map(props.sessions.map((s) => [s.name, sessionTitle(s)]));
    return { names: [...marks.keys()], mark: (n) => marks.get(n) ?? "idle", title: (n) => titles.get(n) ?? n, open: (n) => openSession.current(n) };
  }, [linkKey]);

  const onOpenVisual = useRef(props.onOpenVisual);
  onOpenVisual.current = props.onOpenVisual;
  const openVisual = useCallback((id: string, title: string) => onOpenVisual.current(id, title), []);
  // blimpd serves a file's bytes only with the token in a header, which an <img> can't send: the name only.
  const fileUrl = useCallback(() => null, []);

  // The message box. What's typed and attached stays while the socket reconnects, and while the terminal shows.
  const box = useRef<HTMLTextAreaElement>(null);
  const [text, setText] = useState("");
  const [files, setFiles] = useState<string[]>([]);
  const [uploading, setUploading] = useState(0);
  // Files attached or on their way up, against MAX_FILES.
  const held = useRef(0);
  // This view's own notice (too many files); the socket's (state.notice) shows in the same line.
  const [local, setLocal] = useState<string | null>(null);
  const live = state.phase === "live";
  // While Claude asks something the card answers it; blimpd would refuse a message. An Antigravity session that
  // waits gets the card that sends you to the terminal (chatPrompt).
  const prompt = chatPrompt(session);
  const asked = !!prompt;
  const canSend = live && !uploading && (!!text.trim() || files.length > 0) && !asked;

  // Pasted pictures and dropped files go up to ~/.blimp/uploads (the pane's upload) and go with the next message.
  const attach = async (list: Item[]) => {
    if (!list.length) return;
    const room = MAX_FILES - held.current;
    if (list.length > room) setLocal("At most 10 files on one message");
    const take = list.slice(0, Math.max(0, room));
    if (!take.length) return;
    held.current += take.length;
    setUploading((n) => n + 1);
    try {
      const paths = await props.upload(take);
      held.current -= take.length - paths.length;
      setFiles((f) => [...f, ...paths]);
    } catch {
      held.current -= take.length;
    } finally {
      setUploading((n) => n - 1);
    }
  };
  const attachRef = useRef(attach);
  attachRef.current = attach;
  useEffect(() => {
    if (!props.visible) return;
    const name = session.name;
    const drop = (list: Item[]) => void attachRef.current(list);
    props.drops.set(name, drop);
    return () => void (props.drops.get(name) === drop && props.drops.delete(name));
  }, [props.visible, session.name, props.drops]);

  // Text pasted into the session from elsewhere: into the box at its cursor, unsent, the box focused, as it would
  // land in Claude's input box in the terminal.
  const caret = useRef<number | null>(null);
  useEffect(() => {
    if (!props.visible) return;
    const name = session.name;
    const paste = (s: string) => {
      const el = box.current!;
      const a = el.selectionStart;
      caret.current = a + s.length;
      setText(el.value.slice(0, a) + s + el.value.slice(el.selectionEnd));
      el.focus();
    };
    props.pastes.set(name, paste);
    return () => void (props.pastes.get(name) === paste && props.pastes.delete(name));
  }, [props.visible, session.name, props.pastes]);
  // After what's typed, on a new line, the box focused: sending it queues it again, as one message.
  unqueued.current = (t: string) => {
    const el = box.current!;
    const v = el.value;
    const next = v ? v + "\n" + t : t;
    caret.current = next.length;
    setText(next);
    el.focus();
  };
  useLayoutEffect(() => {
    if (caret.current === null) return;
    box.current!.setSelectionRange(caret.current, caret.current);
    caret.current = null;
  }, [text]);

  const send = () => {
    const c = client.current;
    if (!c || !canSend) return;
    c.clearNotice();
    setLocal(null);
    c.send(text.trim(), files);
    setText("");
    setFiles([]);
    held.current = 0;
    stick.current = true;
    setAway(false);
    toEnd();
  };
  const unattach = (path: string) => {
    held.current--;
    setFiles((f) => f.filter((x) => x !== path));
  };

  // It grows with its text, up to its max-height (about 8 lines), then scrolls. Measured again when shown: hidden, it has no height.
  useLayoutEffect(() => {
    const el = box.current!;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight + el.offsetHeight - el.clientHeight}px`;
  }, [text, props.visible, terminalFontSize]);
  // The keyboard goes to the box when this split has it, so nothing typed reaches the terminal under the chat.
  useEffect(() => {
    if (props.visible && props.focused) box.current?.focus();
  }, [props.visible, props.focused]);

  const notice = state.notice ?? local;
  // A message you sent that Claude Code holds queued shows once, in the queued list.
  const queued = state.queued ?? [];
  // What runs now: Claude's pending tools are named in the activity block, not in the rows; its background jobs
  // are listed under the message box.
  const working = session.state === "working";
  const pending = pendingTools(state.messages, working && !asked);
  const doing = activity({ messages: state.messages, working, draft: !!state.draft, asked, jobs: session.jobs });
  const doingAny = doing.front.length + doing.back.length > 0;
  // How long each has run, counted on once a second while either shows anything.
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!doingAny || !props.visible) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [doingAny, props.visible]);

  // The rows, each day's first under a day line.
  const list = rows(state.messages, pending);
  const rowAt = (r: Row) => (r.kind === "steps" ? r.tools[0].at : r.m.at);
  let lastAt = 0;
  const today = Date.now();
  // What the box's line says about the session: its model and how full Claude's context is, when blimpd says.
  const model = session.pill?.text ?? session.label;
  const ctx = session.context && session.context.limit > 0 ? Math.min(100, Math.round((session.context.used / session.context.limit) * 100)) : null;
  const fresh = away ? newMessages(state.messages, awayAt) : 0;

  return (
    <div
      className="chat"
      data-chat={session.name}
      hidden={!props.visible}
      style={{ fontSize: terminalFontSize + 1 }}
      // A screenshot on the clipboard is attached, as the terminal's paste uploads one (TerminalPane).
      onPaste={(e) => {
        const list = pastedImages([...e.clipboardData.files], e.clipboardData.types.includes("text/plain"));
        if (!list.length) return;
        e.preventDefault();
        void attach(list);
      }}
    >
      <LinksContext value={links}>
        <div className="chat-scroll">
          <div className="chat-list" ref={scroller} onScroll={onScroll}>
            <div className="chat-items" ref={items}>
              {list.map((r) => {
                const at = rowAt(r);
                const day = at > 0 && (!lastAt || !sameDay(lastAt, at));
                if (at > 0) lastAt = at;
                return (
                  <Fragment key={r.kind === "steps" ? r.id : r.m.id}>
                    {day && (
                      <div className="chat-r chat-day">
                        <div className="chat-sep">{dayLabel(at, today)}</div>
                      </div>
                    )}
                    {r.kind === "steps" ? <StepsRow tools={r.tools} /> : <ChatMessageView m={r.m} onOpenVisual={openVisual} fileUrl={fileUrl} />}
                  </Fragment>
                );
              })}
              {state.outgoing.filter((o) => !(o.state === "sent" && isQueued(o.text, queued))).map((o) => (
                <div key={o.id} className="chat-r chat-turn">
                  <div className={"chat-msg user pending" + (o.state === "failed" ? " failed" : "")}>
                    {o.text}
                    {o.state === "failed" && (
                      <div className="chat-error">
                        <span>{o.error}</span>
                        <span className="chat-error-actions">
                          <button onClick={() => client.current?.retry(o.id)}>Send again</button>
                          <button
                            onClick={() => {
                              client.current?.discard(o.id);
                              if (!text) setText(o.text);
                            }}
                          >
                            Remove
                          </button>
                        </span>
                      </div>
                    )}
                  </div>
                </div>
              ))}
              {state.draft && (
                <div className="chat-r chat-reply">
                  <div className="chat-msg assistant draft">{state.draft}</div>
                  <span className="chat-c3 chat-writing">Writing</span>
                </div>
              )}
              {state.phase === "unreadable" && (
                <div className="chat-r">
                  <div className="chat-status">
                    There's no conversation to show yet.
                    <button onClick={props.onTerminal}>Open terminal</button>
                  </div>
                </div>
              )}
              {state.phase === "reconnecting" && (
                <div className="chat-r">
                  <div className="chat-status">Reconnecting…</div>
                </div>
              )}
              {state.phase === "ended" && (
                <div className="chat-r">
                  <div className="chat-status">This session has ended.</div>
                </div>
              )}
              {prompt && (
                <div className="chat-r chat-asks">
                  <span className="chat-rail chat-node">
                    <span className="ask" aria-hidden>
                      ?
                    </span>
                  </span>
                  <PromptCard
                    key={JSON.stringify(prompt)}
                    prompt={prompt}
                    ready={live}
                    notice={state.notice}
                    // The last notice goes, so a refusal of this answer shows as a new one (and frees the card).
                    onAnswer={(a) => (client.current?.clearNotice(), client.current?.answer(a))}
                    onDismiss={(at) => (client.current?.clearNotice(), client.current?.dismiss(at))}
                    onDeny={(at, why) => (client.current?.clearNotice(), client.current?.deny(at, why))}
                    onTerminal={props.onTerminal}
                  />
                </div>
              )}
              {/* Small lines where the reply will come, like a step's; Stop is in the box. */}
              <ChatActivity front={doing.front} now={now} />
              {state.queued && (
                <div className="chat-r chat-queued">
                  <div>
                    <div className="chat-queued-caption">
                      <Icon name="clock" />
                      Queued, sends when this reply ends
                      <button onClick={() => (client.current?.clearNotice(), client.current?.unqueue())} title="Take the queued messages back into the message box">
                        Edit
                      </button>
                    </div>
                    {state.queued.map((q, i) => (
                      <div key={i} className="chat-msg user pending queued">
                        {q}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </div>
          {away && (
            <div className="chat-jump-anchor">
              <div className="chat-r">
                <button
                  className="chat-jump"
                  onClick={() => {
                    stick.current = true;
                    setAway(false);
                    toEnd();
                  }}
                >
                  <Icon name="down" />
                  Jump to latest
                  {fresh > 0 && <span className="chat-jump-n">{fresh} new</span>}
                </button>
              </div>
            </div>
          )}
        </div>
      </LinksContext>
      {notice && (
        <div className="chat-notice-row">
          <div className="chat-r">
            <div className="chat-notice" role="status">
              <span>{notice}</span>
              <button
                className="tab-close"
                aria-label="Dismiss"
                onClick={() => {
                  client.current?.clearNotice();
                  setLocal(null);
                }}
              >
                ×
              </button>
            </div>
          </div>
        </div>
      )}
      <form
        className="chat-box"
        onSubmit={(e) => {
          e.preventDefault();
          send();
        }}
      >
        <div className="chat-r">
          <div className="chat-span">
            <div className="chat-box-row">
              {files.length > 0 && (
                <div className="chat-files">
                  {files.map((f) => (
                    <span key={f} className="chat-file" title={f}>
                      {baseName(f)}
                      <button type="button" aria-label={`Remove ${baseName(f)}`} onClick={() => unattach(f)}>
                        ×
                      </button>
                    </span>
                  ))}
                </div>
              )}
              <textarea
                ref={box}
                aria-label="Message"
                placeholder={asked ? "Answer the question above first" : "Message"}
                rows={1}
                value={text}
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => {
                  // Enter sends, ⇧Enter is a new line, and Enter that ends an input method's composing is the method's.
                  if (e.key !== "Enter" || e.shiftKey || e.nativeEvent.isComposing) return;
                  e.preventDefault();
                  send();
                }}
              />
              <div className="chat-box-tools">
                <button type="button" className="chat-attach" aria-label="Attach files" title="Attach files" onClick={() => void pickFiles().then((list) => attach(list))}>
                  <Icon name="clip" />
                </button>
                <span className="chat-ctx">
                  {model && <span className="chat-ctx-model">{model}</span>}
                  {ctx !== null && (
                    <span className="chat-meter" title={`${ctx}% of ${agentName(session)}'s context is used`}>
                      <i style={{ ["--used" as string]: `${ctx}%` }} />
                      {ctx}% context
                    </span>
                  )}
                </span>
                {session.state === "working" && !asked && (
                  <button type="button" className="chat-stop" aria-label="Stop" title={`Stop ${agentName(session)}`} onClick={() => client.current?.stop()}>
                    <Icon name="stop" />
                    Stop
                  </button>
                )}
                <button type="submit" className="chat-send" aria-label="Send" title="Send (Enter)" disabled={!canSend}>
                  <Icon name="up" />
                </button>
              </div>
            </div>
            {/* The background jobs, in place of the hints while there are any. */}
            {doing.back.length ? (
              <ChatJobs jobs={doing.back} now={now} />
            ) : (
              <div className="chat-hints">
                <span>Enter to send</span>
                <span>Shift+Enter for a new line</span>
              </div>
            )}
          </div>
        </div>
      </form>
    </div>
  );
}
