import { useEffect, useRef, useState } from "react";
import { Api, ApiError, type AccountAction, type AccountStatus } from "../lib/api";
import type { Execution } from "../lib/executions";
import { openWebLink } from "../lib/links";
import { HarnessLogo } from "./HarnessLogo";

const names = { codex: "Codex", claude: "Claude", antigravity: "Antigravity" };
type Provider = keyof typeof names;
export type AccountTarget = { environment: string; provider?: string };
type Environment = Execution & { label: string; ticket: () => Promise<string> };
type Intended = { kind: Provider; email: string; orgId?: string };

export function AIAccounts({ target, load }: {
  target?: AccountTarget;
  load: () => Promise<Environment[]>;
}) {
  const [environments, setEnvironments] = useState<Environment[]>();
  const [selection, setSelection] = useState(target?.environment);
  const [intended, setIntended] = useState<Intended>();
  const [offline, setOffline] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let active = true;
    void load().then(list => {
      if (!active) return;
      setEnvironments(list);
      setOffline(false);
      if (list.length === 1) setSelection(previous => previous || list[0].id);
    }, () => { if (active) { setOffline(true); setEnvironments(undefined); } });
    return () => { active = false; };
  }, [load, revision]);
  const selected = environments?.find(e => e.id === selection);
  return <>
    <p className="settings-note">Sign in separately on each machine. A connected login doesn’t guarantee access to every model. Your session and default stay where they are.</p>
    <div className="settings-row">
      <label className="settings-label">Environment
        <select aria-label="Account environment" value={selection ?? ""} onChange={e => { setIntended(undefined); setSelection(e.target.value); }}>
          {!selected && <option disabled value={selection ?? ""}>{offline ? "Offline" : !environments ? "Checking…" :
            selection ? "Environment unavailable" : !environments.length ? "No project access" : "Choose an environment"}</option>}
          {environments?.map(e => <option value={e.id} key={e.id}>{e.label}</option>)}
        </select>
      </label>
      <button onClick={() => setRevision(n => n + 1)}>Refresh</button>
    </div>
    {selected && (Object.keys(names) as Provider[]).map(kind =>
      <AccountRow key={selected.id + kind + revision} kind={kind} grant={selected} load={load}
        others={environments!.filter(e => e.workspace === selected.workspace && e.id !== selected.id)}
        intended={intended?.kind === kind ? intended : undefined}
        reuse={(id, identity) => { setIntended(identity); setSelection(id); }}
        focused={intended ? intended.kind === kind : target?.provider === kind && target.environment === selected.id} />)}
    {!selected && environments && !environments.length &&
      <p className="settings-note">Ask your operator for a private project connection. Browser Codex sign-in only enables text replies.</p>}
  </>;
}

function AccountRow({ grant, kind, focused, load, others, intended, reuse }: {
  others: Environment[]; intended?: Intended; reuse: (id: string, identity: Intended) => void;
  grant: Environment; kind: Provider; focused: boolean; load: () => Promise<Environment[]>;
}) {
  const row = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<AccountStatus>();
  const [email, setEmail] = useState(intended?.email ?? "");
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const sequence = useRef(0);
  const name = names[kind];
  const state = status?.state;
  const clearable = state === "occupied" || status?.clearable;
  const different = intended && status?.state === "connected" &&
    (status.email?.toLowerCase() !== intended.email.toLowerCase() || status.orgId !== intended.orgId);
  async function run(action: AccountAction = "status", code?: string) {
    const id = ++sequence.current;
    if (action !== "status") { setBusy(true); setError(""); setConfirm(false); }
    try {
      const current = (await load()).find(e => e.id === grant.id && e.base === grant.base);
      if (sequence.current !== id) return;
      if (!current) return setStatus({ state: "denied" });
      const api = new Api(current);
      if (action === "logout" || action === "clear") {
        const latest = await api.projectAccount(current, kind, "status", {
          ticket: kind === "codex" ? undefined : await current.ticket(),
        });
        if (sequence.current !== id) return;
        if (latest.state !== state || latest.email !== status?.email || latest.orgId !== status?.orgId) {
          setStatus(latest);
          setError("The account changed. Check it before signing out.");
          return;
        }
      }
      const ticket = kind === "codex" ? undefined : await current.ticket();
      if (sequence.current !== id) return;
      const result = await api.projectAccount(current, kind, action, {
        ticket, code, attempt: status?.attempt,
        ...(action === "login" && email && { email: email.trim(), orgId: intended?.orgId }),
      });
      if (sequence.current === id) {
        setStatus(result);
        if (result.state !== state || result.email !== status?.email || result.orgId !== status?.orgId) setConfirm(false);
      }
    } catch (e) {
      if (sequence.current !== id) return;
      if (e instanceof ApiError && e.status === 409 && action !== "status") {
        setError("Account action failed. Check the login and try again.");
        void run();
      } else setStatus({ state: e instanceof ApiError ? e.status === 404 ? "update" : "denied" : "offline" });
    } finally {
      if (id === sequence.current) setBusy(false);
    }
  }
  useEffect(() => {
    if (focused) row.current?.focus();
    void run();
    return () => { sequence.current++; };
  }, []);
  useEffect(() => {
    if (busy) return;
    const refresh = () => void run();
    window.addEventListener("focus", refresh);
    const timer = setTimeout(refresh, state === "pending" ? 1500 : state === "offline" ? 5000 : 30000);
    return () => { clearTimeout(timer); window.removeEventListener("focus", refresh); };
  }, [status, busy]);
  const detail = {
    connected: "Connected on " + grant.destination + (status?.email ? " · " + status.email : ""),
    enroll: "Sign in with your " + name + " account on " + grant.destination + ".",
    occupied: name + " is already signed in here without approval. Sign out before starting a fresh login.",
    review: "Check this account against the provider page before approving it on " + grant.destination + ".",
    login: "Sign in with your verified account.",
    missing: "Ask your operator to install " + (kind === "antigravity" ? "agy" : kind) + " on this environment.",
    setup: "Setup required. Ask your operator to verify and bind your " +
      (kind === "claude" ? "Claude email and organization" : kind === "codex" ? "ChatGPT user and workspace" : "Google email") + " on " + grant.destination + ".",
    mismatch: clearable ? "That login didn’t match. Sign out and try again." : "Account mismatch. Access blocked. Restore the intended login on " + grant.destination + ".",
    unverified: kind === "antigravity" ? "Antigravity couldn’t confirm a signed-in email in its usage report. Neon stays blocked." :
      kind === "claude" ? "Claude couldn’t confirm a subscription login, email and organization. Fable stays blocked." :
      "Cannot verify the file-backed ChatGPT login. Check Codex login status.",
    pending: status?.url ? "Finish sign-in with " + name + ". Keep your code private." : "Waiting for " + name + "…",
    failed: "Sign-in failed. Retry or ask your operator to run " +
      (kind === "claude" ? "claude auth login --claudeai" : kind === "codex" ? "codex login --device-auth" : "agy login --no-browser") +
      " in your dedicated environment.",
    expired: "Sign-in expired.",
    offline: "Environment offline. Reconnect to check this login.",
    update: "Update this environment to manage accounts.",
    denied: "Access changed. Check your private project connection.",
  };
  return <div className="settings-row ai-account" role="group" aria-label={name} tabIndex={-1} ref={row}>
    <HarnessLogo harness={kind}/>
    <div className="settings-label">
      <strong>{name}</strong>
      <span className="settings-note" role="status">{state ? detail[state] : "Checking…"}</span>
      {different && <span role="alert">This machine uses a different account or organization. Its login is unchanged.</span>}
      {error && <span role="alert">{error}</span>}
      {(state === "enroll" || status?.enroll) && <>
        {intended?.orgId && <span className="settings-note">Use organization {intended.orgId}</span>}
        <form onSubmit={e => { e.preventDefault(); void run("login"); }}>
          <input aria-label="Account email" placeholder="Account email" type="email" required maxLength={254}
            autoComplete="off" value={email} onChange={e => setEmail(e.target.value)} readOnly={!!intended}/>
          <button disabled={busy}>{state === "enroll" ? "Connect" : "Retry"}</button>
        </form>
      </>}
      {state === "review" && <>
        <strong>{status?.email}</strong>
        {status?.orgId && <span>Organization {status.orgId}</span>}
        <button disabled={busy} onClick={() => void run("approve")}>Approve on {grant.destination}</button>
      </>}
      {state === "connected" && status?.email && others.map(other =>
        <button key={other.id} disabled={busy} onClick={() => reuse(other.id, { kind, email: status.email!, orgId: status.orgId })}>
          Check on {other.destination}
        </button>)}
      {status?.state === "pending" && status.url && <>
        <button onClick={() => openWebLink(status.url!, () => setError("Could not open your browser."))}>Open {name} sign-in</button>
        {status.code ? <strong style={{userSelect:"all"}}>{status.code}</strong> :
          <form key={status.attempt} onSubmit={e => {
            e.preventDefault();
            const field = e.currentTarget.elements.namedItem("code") as HTMLInputElement;
            void run("submit", field.value.trim());
            field.value = "";
          }}>
            <input type="password" name="code" required autoComplete="off" aria-label="Authorization code" placeholder="Authorization code"/>
            <button disabled={busy}>Continue</button>
          </form>}
      </>}
      {(clearable || state === "connected") && confirm && <span className="settings-note">
        Sign out of {name} on {grant.destination} for all your devices? New turns and resumes need sign-in again. History and other providers stay in place.
      </span>}
    </div>
    {(clearable || state === "connected") && (confirm ? <>
      <button disabled={busy} onClick={() => setConfirm(false)}>Cancel</button>
      <button disabled={busy} onClick={() => void run(clearable ? "clear" : "logout")}>Confirm sign out</button>
    </> : <button disabled={busy} onClick={() => setConfirm(true)}>{clearable ? "Sign out" : "Disconnect"}</button>)}
    {(state === "pending" || state === "review") && status?.attempt && <button disabled={busy} onClick={() => void run("cancel")}>Cancel</button>}
    {!status?.enroll && (state === "login" || state === "expired" || state === "failed") &&
      <button disabled={busy} onClick={() => void run("login")}>{state === "login" ? "Connect" : "Retry"}</button>}
  </div>;
}
