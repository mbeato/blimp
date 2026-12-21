import { useEffect, useRef, useState, type ReactNode } from "react";
import type { Api, Kind, Secret } from "../lib/api";
import { errorText, inTauri, managed, type ServerLink } from "../lib/connection";
import { changeSettings, DEFAULTS, useSettings, type Settings } from "../lib/settings";
import { relTime } from "../lib/time";
import { appVersion } from "../lib/version";
import { Dialog, DialogClose } from "./Dialog";
import { IntegrationsSection } from "./IntegrationsSection";

const sections = {
  Appearance: "M3 4h18v13H3zM8 21h8m-4-4v4M12 4v13",
  Terminal: "M3 4h18v16H3zM7 9l3 3-3 3m6 0h4",
  Editor: "M4 16 16 4a2.8 2.8 0 0 1 4 4L8 20l-5 1zM14 6l4 4",
  Notifications: "M4 17h16l-2-4V9a6 6 0 0 0-12 0v4zM10 20q2 2 4 0",
  Multiplayer: "M3 18v-1a5 5 0 0 1 10 0v1M5 7a3 3 0 1 0 6 0 3 3 0 1 0-6 0M15 4a3 3 0 0 1 0 6m1 2a5 5 0 0 1 5 5v1",
  "AI Accounts": "M4 20v-2a6 6 0 0 1 12 0v2M10 4a4 4 0 1 0 0 8 4 4 0 1 0 0-8M17 9l2 2 4-5",
  Models: "M12 2 3 7v10l9 5 9-5V7zM3 7l9 5 9-5m-9 5v10",
  Integrations: "M8 3v5m8-5v5M5 8h14v3a7 7 0 0 1-14 0zm7 10v4",
  Assistant: "M10 4Q11 12 19 13 11 14 10 22 9 14 1 13 9 12 10 4ZM19 2v6m-3-3h6",
  Overlap: "M9 9h11v11H9zM4 4h11v11H4z",
  Updates: "M20 10a8 8 0 1 0-2 8M20 4v6h-6m-2 6V9m-3 3 3-3 3 3",
};
type Section = keyof typeof sections;

// Settings (⌘,): every change applies at once, in every window, and is kept on this Mac.
// Models, Integrations and Assistant are the exceptions: keys, sign-ins, integrations and the assistant belong to each server, where sessions run.
// at: open scrolled to that section (the session chevron's "Models and keys…").
// onCodexSignIn: start Codex's sign-in in a session on that server.
export function SettingsDialog(props: { onClose: () => void; at?: "models" | "accounts"; overview?: ReactNode; accounts?: ReactNode; urbyStatus?: string; links: ServerLink[]; onCodexSignIn: (l: ServerLink) => void }) {
  const s = useSettings();
  const multiplayer = !managed && inTauri() && /Mac/.test(navigator.userAgent);
  const body = useRef<HTMLDivElement>(null);
  const [current, setCurrent] = useState<Section>(props.at === "accounts" ? "AI Accounts" : props.at ? "Models" : props.overview ? "Multiplayer" : "Appearance");
  const jump = (name: Section) => {
    if (name === "AI Accounts") {
      setCurrent(name);
      return;
    }
    if (body.current) body.current.hidden = false;
    body.current?.querySelector(`section[aria-label="${name}"]`)?.scrollIntoView({ block: "start" });
    setCurrent(name);
  };
  useEffect(() => {
    if (props.at === "models") jump("Models");
  }, [props.at]);
  const followScroll = () => {
    if (current === "AI Accounts") return;
    const el = body.current!;
    const atEnd = el.scrollTop + el.clientHeight >= el.scrollHeight - 1;
    // Several short sections can share the final scroll position. Keep the one clicked.
    const groups = [...el.querySelectorAll<HTMLElement>(":scope > section")];
    if (atEnd && groups.some((s) => s.getAttribute("aria-label") === current && s.offsetTop >= el.scrollTop - 1)) return;
    const section = atEnd ? groups.at(-1) : groups.reverse().find((s) => s.offsetTop <= el.scrollTop + 24);
    if (section) setCurrent(section.getAttribute("aria-label") as Section);
  };
  const set = (patch: Partial<Settings>) => void changeSettings(patch);
  const check = (k: keyof Settings, label: string, note?: string) => (
    <Row label={label} note={note}>
      <input type="checkbox" aria-label={label} checked={s[k] as boolean} onChange={(e) => set({ [k]: e.target.checked })} />
    </Row>
  );
  const size = (k: "terminalFontSize" | "editorFontSize", label: string) => (
    <Row label={label}>
      <input type="number" aria-label={label} min={9} max={28} value={s[k]} onChange={(e) => e.target.value && set({ [k]: Number(e.target.value) })} />
    </Row>
  );
  return (
    <Dialog className="settings" onClose={props.onClose}>
      <nav className="settings-nav" aria-label="Settings sections">
        <h2>Settings</h2>
        {(Object.keys(sections) as Section[]).filter(name => name === "Multiplayer" ? multiplayer || props.overview : name !== "AI Accounts" || props.accounts).map((name) => (
          <button key={name} aria-current={current === name ? "location" : undefined} onClick={() => jump(name)}>
            <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
              <path d={sections[name]} />
            </svg>
            {name}
          </button>
        ))}
      </nav>
      <div className="settings-main">
        <div className="settings-head">
          <span>blimp {appVersion}</span>
          {current !== "AI Accounts" && <button className="link-button" onClick={() => set(DEFAULTS)}>Reset all</button>}
          <DialogClose label="Close settings" onClose={props.onClose} />
        </div>
        {current === "AI Accounts" && <div className="settings-body">
          <section aria-label="AI Accounts"><h3>AI Accounts</h3>{props.accounts ?? props.urbyStatus ?? "Multiplayer is off."}</section>
        </div>}
        <div className="settings-body" ref={body} onScroll={followScroll} hidden={current === "AI Accounts"}>
          {(multiplayer || props.overview) && <section aria-label="Multiplayer">
            <h3>Multiplayer</h3>
            {props.overview}
            {multiplayer && check("urby", "Connect to Urby", "Use this Mac’s existing Urby setup and Keychain access. Reconnect automatically. Private channels, history and files stay private.")}
            {multiplayer && s.urby && <p className="settings-note" role="status">{props.urbyStatus}{props.accounts && ". Right-click a workspace and choose Connect collaboration to open a channel."}</p>}
          </section>}
          <section aria-label="Appearance">
            <h3>Appearance</h3>
            <Row label="Theme">
              <select aria-label="Theme" value={s.theme} onChange={(e) => set({ theme: e.target.value as Settings["theme"] })}>
                <option value="system">System</option>
                <option value="light">Light</option>
                <option value="dark">Dark</option>
              </select>
            </Row>
            {size("terminalFontSize", "Terminal text size")}
            {size("editorFontSize", "Editor text size")}
          </section>
          <section aria-label="Terminal">
            <h3>Terminal</h3>
            <Row label="Open sessions as">
              <select aria-label="Open sessions as" value={s.sessionView} onChange={(e) => set({ sessionView: e.target.value as Settings["sessionView"] })}>
                <option value="chat">Chat</option>
                <option value="terminal">Terminal</option>
              </select>
            </Row>
            <Row label="Cursor">
              <select aria-label="Cursor" value={s.cursorStyle} onChange={(e) => set({ cursorStyle: e.target.value as Settings["cursorStyle"] })}>
                <option value="block">Block</option>
                <option value="bar">Bar</option>
                <option value="underline">Underline</option>
              </select>
            </Row>
            {check("cursorBlink", "Blinking cursor")}
            <Row label="Scrollback" note="Lines each terminal keeps">
              <input type="number" aria-label="Scrollback" min={1000} max={100000} step={1000} value={s.scrollback} onChange={(e) => e.target.value && set({ scrollback: Number(e.target.value) })} />
            </Row>
            {check("optionIsMeta", "Option key as Meta", "Send Esc before a letter for shell shortcuts. Disable to type é.")}
          </section>
          <section aria-label="Editor">
            <h3>Editor</h3>
            {check("autosave", "Autosave", "When off, files save on ⌘S or when closed.")}
            {check("wordWrap", "Wrap long lines")}
            {check("minimap", "Minimap")}
          </section>
          <section aria-label="Notifications">
            <h3>Notifications</h3>
            {check("notifications", "Notify when a session waits for you")}
            {check("dockBadge", "Dock badge with the number waiting")}
          </section>
          <section aria-label="Models">
            <h3>Models</h3>
            {props.links.length === 0 && <p className="settings-note">Connect to a server to set its keys.</p>}
            {props.links.map((l) => (
              <Models key={l.key} link={l} named={props.links.length > 1} onCodexSignIn={() => props.onCodexSignIn(l)} />
            ))}
          </section>
          <section aria-label="Integrations">
            <h3>Integrations</h3>
            {props.links.length === 0 && <p className="settings-note">Connect to a server to manage shared integrations.</p>}
            {props.links.map((l) => (
              <IntegrationsSection key={l.key} link={l} named={props.links.length > 1} />
            ))}
          </section>
          <section aria-label="Assistant">
            <h3>Assistant</h3>
            {props.links.length === 0 && <p className="settings-note">Connect to a server to turn it on.</p>}
            {props.links.map((l) => (
              <Assistant key={l.key} link={l} named={props.links.length > 1} />
            ))}
          </section>
          <section aria-label="Overlap">
            <h3>Overlap awareness</h3>
            {props.links.length === 0 && <p className="settings-note">Connect to a server to configure sibling session overlap warnings.</p>}
            {props.links.map((l) => (
              <SiblingsToggle key={l.key} link={l} named={props.links.length > 1} />
            ))}
          </section>
          <section aria-label="Updates">
            <h3>Updates</h3>
            {managed ? <p className="settings-note">Blimp Dev is updated separately.</p> : check("autoUpdate", "Check for updates automatically", "To check now, choose blimp → Check for Updates…")}
          </section>
        </div>
      </div>
    </Dialog>
  );
}

// One server's assistant (PUT /assistant): on, blimpd keeps one Claude chat running that isn't a project; off ends that
// chat, after a question here (not confirm()). The box follows link.assistantOn, which blimpd's events message keeps;
// an older blimpd never sends it, and its server shows nothing here.
function Assistant(props: { link: ServerLink; named: boolean }) {
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState("");
  const on = props.link.assistantOn;
  if (on === null) return null;
  const turn = (v: boolean) => {
    setAsking(false);
    setError("");
    props.link.setAssistant(v).then(
      () => setError(""),
      (e) => setError(errorText(e)),
    );
  };
  return (
    <div className="models" data-server={props.link.key}>
      {props.named && <h4 title={props.link.key}>{props.link.name}</h4>}
      <Row label="Assistant" note="One Claude chat that isn't a project. It can look at every project and asks before it acts.">
        <input type="checkbox" aria-label="Assistant" checked={on} onChange={(e) => (e.target.checked ? turn(true) : setAsking(true))} />
      </Row>
      {asking && (
        <div className="settings-confirm">
          <span>Turn off the assistant? Its chat ends.</span>
          <button className="danger" onClick={() => turn(false)}>
            Turn Off
          </button>
          <button
            onClick={() => {
              setAsking(false);
              setError("");
            }}
          >
            Cancel
          </button>
        </div>
      )}
      {error && <p className="settings-error">{error}</p>}
    </div>
  );
}

// One server's live conflict radar, active siblings whiteboard & smart relevance heads-ups (GET/PUT /siblings).
// Silently hidden on older blimpd versions that return 404.
function SiblingsToggle(props: { link: ServerLink; named: boolean }) {
  const api = props.link.api;
  const [on, setOn] = useState<boolean | null>(null);
  const [pings, setPings] = useState<boolean | null>(null);
  const [error, setError] = useState("");
  const reqId = useRef(0);
  const pingsReqId = useRef(0);
  useEffect(() => {
    if (!api) return;
    let live = true;
    api.siblings().then(
      (r) => {
        if (!live) return;
        setOn(r.on);
        setPings(typeof r.pings === "boolean" ? r.pings : null);
      },
      () => {
        if (!live) return;
        setOn(null);
        setPings(null);
      },
    );
    return () => void (live = false);
  }, [api]);
  if (!api || on === null) return null;
  const toggle = (v: boolean) => {
    const id = ++reqId.current;
    const pId = pingsReqId.current;
    setOn(v);
    setError("");
    api.setSiblings(v).then(
      () => {
        if (reqId.current !== id || !v) return;
        // Re-read effective pings state only when turning parent back on, without clobbering newer ping toggles.
        api.siblings().then(
          (r) => reqId.current === id && pingsReqId.current === pId && typeof r.pings === "boolean" && setPings(r.pings),
          (e) => reqId.current === id && setError(errorText(e)),
        );
      },
      (e) => {
        if (reqId.current !== id) return;
        setOn(!v);
        setError(errorText(e));
      },
    );
  };
  const togglePings = (v: boolean) => {
    const id = ++pingsReqId.current;
    const prev = pings;
    setPings(v);
    setError("");
    api.setPings(v).catch((e) => {
      if (pingsReqId.current !== id) return;
      setPings(prev);
      setError(errorText(e));
    });
  };
  return (
    <div className="models" data-server={props.link.key}>
      {props.named && <h4 title={props.link.key}>{props.link.name}</h4>}
      <Row
        label="Cross-session overlap awareness"
        note="Warns sessions and shows badges when two live sessions edit the same files or branches in a repo."
      >
        <input type="checkbox" aria-label="Cross-session overlap awareness" checked={on} onChange={(e) => toggle(e.target.checked)} />
      </Row>
      {pings !== null && (
        <Row
          label="Smart cross-session heads-ups"
          note="Checks finished sibling turns with a fast background model and surfaces only relevant findings."
        >
          <input
            type="checkbox"
            aria-label="Smart cross-session heads-ups"
            checked={on && pings}
            disabled={!on}
            onChange={(e) => togglePings(e.target.checked)}
          />
        </Row>
      )}
      {error && <p className="settings-error">{error}</p>}
    </div>
  );
}

// One server's keys and sign-ins. A key typed here is sent once (PUT /keys/zai) and the field
// cleared: the app never keeps it, and the server never sends it back.
function Models(props: { link: ServerLink; named: boolean; onCodexSignIn: () => void }) {
  const api = props.link.api!;
  const [zai, setZai] = useState<boolean | null>(null);
  const [kinds, setKinds] = useState<Kind[] | null>(null);
  const [key, setKey] = useState("");
  const [error, setError] = useState("");
  const load = () => {
    api.keys().then((k) => setZai(k.zai), (e) => setError(errorText(e)));
    api.kinds().then(setKinds, () => {});
  };
  useEffect(load, [api]);
  const change = async (f: () => Promise<void>) => {
    try {
      await f();
      setError("");
      load();
    } catch (e) {
      setError(errorText(e));
    }
  };
  const save = () =>
    key.trim() &&
    change(async () => {
      await api.setZaiKey(key.trim());
      setKey("");
    });
  const codex = kinds?.find((k) => k.id === "codex");
  return (
    <div className="models" data-server={props.link.key}>
      {props.named && <h4 title={props.link.key}>{props.link.name}</h4>}
      <Row div label="Z.ai key" note={`For Claude Code on GLM. ${zai === null ? "" : zai ? "Set" : "Not set"}`}>
        <input
          type="password"
          aria-label="Z.ai key"
          placeholder={zai ? "Replace key" : "Paste key"}
          autoComplete="off"
          spellCheck={false}
          value={key}
          onChange={(e) => setKey(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && void save()}
        />
        <button disabled={!key.trim()} onClick={() => void save()}>
          Save
        </button>
        {zai && <button onClick={() => void change(() => api.removeZaiKey())}>Remove</button>}
      </Row>
      <Row div label="Codex" note={!codex ? "" : !codex.available ? "Not installed" : codex.note === "signed in" ? "Signed in" : "Not signed in"}>
        {codex?.available && <button onClick={props.onCodexSignIn}>Sign in</button>}
      </Row>
      <Secrets api={api} />
      <p className="settings-note">Your own kinds of session live in ~/.blimp/kinds.json on the server.</p>
      {error && <p className="settings-error">{error}</p>}
    </div>
  );
}

// The secrets given to that server's sessions (a session's right-click, Give a Secret…): names only,
// each with Remove. Nothing shows for a blimpd without secrets (older: 404).
function Secrets(props: { api: Api }) {
  const [list, setList] = useState<Secret[] | null>(null);
  const [error, setError] = useState("");
  const load = () => void props.api.secrets().then(setList, () => setList(null));
  useEffect(load, [props.api]);
  if (!list) return null;
  const remove = (name: string) =>
    props.api.removeSecret(name).then(
      () => (setError(""), load()),
      (e) => setError(errorText(e)),
    );
  return (
    <div className="secrets">
      <Row div label="Secrets" note={list.length ? "Claude reads them from files on the server" : "None yet. Give one from a session's right-click menu."}>
        {null}
      </Row>
      {list.map((s) => (
        <Row div key={s.name} label={s.name} note={`Saved ${relTime(s.mtime)}`}>
          <button aria-label={`Remove ${s.name}`} onClick={() => void remove(s.name)}>
            Remove
          </button>
        </Row>
      ))}
      {error && <p className="settings-error">{error}</p>}
    </div>
  );
}

// div: for rows with buttons, where a click on the text mustn't press one.
function Row(props: { label: string; note?: string; div?: boolean; children: ReactNode }) {
  const Tag = props.div ? "div" : "label";
  return (
    <Tag className="settings-row">
      <span className="settings-label">
        {props.label}
        {props.note && <span className="settings-note">{props.note}</span>}
      </span>
      {props.children}
    </Tag>
  );
}
