import { useEffect, useState } from "react";
import { startAuthentication, startRegistration, type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON } from "@simplewebauthn/browser";
import { hostedRequest, invitationCode } from "../lib/hosted";
import { CopyValue, InviteField } from "./HostedInvitations";
import blimpInk from "../assets/blimp-ink.svg";
import blimpSilver from "../assets/blimp-silver.svg";
import { errorText } from "../lib/connection";

type Login = { device: { id: string }; recovery?: string };
type Passkey = { id: string; createdAt: number };
type BrowserDevice = { id: string; name: string; expiresAt?: number };

async function addKey(device: string) {
  const optionsJSON = await hostedRequest<PublicKeyCredentialCreationOptionsJSON>(device, "/account/passkeys/options", {});
  const credential = await startRegistration({ optionsJSON });
  return hostedRequest<{ passkeys: Passkey[] }>(device, "/account/passkeys", credential);
}

function problem(e: unknown) {
  return e instanceof Error && ["NotAllowedError", "AbortError"].includes(e.name)
    ? "Passkey request canceled. Try again or use a code." : errorText(e);
}

function Recovery({ value }: { value: string }) {
  return <>
    <p>Save this one-use recovery code in your password manager. It’s the only time Blimp will show it.</p>
    <CopyValue key={value} label="Recovery code" value={value}/>
  </>;
}

type Method = "passkey" | "invite" | "device" | "recovery";
export function HostedSignIn({ incoming, connected, issue }: {
  incoming: string; connected: (pending: string) => void; issue: string;
}) {
  const [mode, setMode] = useState<Method>(incoming ? "invite" : "passkey");
  const [value, setValue] = useState(incoming);
  const pending = invitationCode(value, location.origin);
  const [setup, setSetup] = useState<Login>();
  const [added, setAdded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(issue);
  const switchTo = (next: Method) => { setMode(next); setError(""); };
  const invite = mode === "invite", recover = mode === "recovery";
  const label = invite ? "Invitation" : recover ? "Recovery code" : "Device code";
  async function signIn(data: FormData) {
    if (mode === "passkey") {
      const optionsJSON = await hostedRequest<PublicKeyCredentialRequestOptionsJSON>("", "/auth/options", {});
      const credential = await startAuthentication({ optionsJSON });
      return hostedRequest<Login>("", "/auth/sign-in", credential);
    }
    const code = String(data.get("code")).trim();
    if (invite) return hostedRequest<Login>("", "/invites/redeem", { invite: pending, name: data.get("name") });
    return hostedRequest<Login>("", recover ? "/auth/recover" : "/devices/redeem", { code });
  }
  return <div className="mp-screen mp-signin"><form className="mp-card" onSubmit={async e => {
    e.preventDefault();
    if (busy) return;
    if (setup) return connected(invite ? "" : pending);
    setBusy(true);
    setError("");
    try {
      const login = await signIn(new FormData(e.currentTarget));
      if (login.recovery) setSetup(login);
      else connected(invite ? "" : pending);
    } catch (e) { setError(problem(e)); }
    finally { setBusy(false); }
  }}>
    <header>
      <picture><source srcSet={blimpInk} media="(prefers-color-scheme: light)"/><img src={blimpSilver} alt="Blimp"/></picture>
      <div><h2>{document.title}</h2><p>{location.host}</p></div>
    </header>
    {setup?.recovery ? <>
      <h3>Keep access to your account</h3>
      <Recovery value={setup.recovery}/>
      {added ? <strong>Passkey added</strong> : <>
        <p>Add a passkey to sign in with your fingerprint, face or device PIN.</p>
        <button type="button" disabled={busy} onClick={async () => {
          setBusy(true);
          setError("");
          try { await addKey(setup.device.id); setAdded(true); }
          catch (e) { setError(problem(e)); }
          finally { setBusy(false); }
        }}>Add a passkey</button>
      </>}
      <button className="mp-primary" disabled={busy}>Continue to Blimp</button>
    </> : mode === "passkey" ? <>
      {pending && <p>Sign in to join with your existing account. You’ll confirm the invitation next.</p>}
      <button className="mp-primary" disabled={busy}>Sign in with a passkey</button>
      <button type="button" disabled={busy} onClick={() => switchTo("invite")}>{pending ? "Back to invitation" : "Use an invitation"}</button>
      <div className="mp-options">
        <button type="button" disabled={busy} onClick={() => switchTo("recovery")}>Recover account</button>
        <button type="button" disabled={busy} onClick={() => switchTo("device")}>Use a device code</button>
      </div>
    </> : <>
      <h3>{invite ? "Join a workspace" : recover ? "Recover account" : "Sign in with a device code"}</h3>
      <p>{invite ? "Choose the name people in this workspace will see." :
        recover ? "Your recovery code signs out all devices and removes your old passkeys. You’ll get a new code." :
        "On a signed-in device, open Workspace → Account & devices → Link a device. You can also use a setup code from the server owner."}</p>
      {invite ? <>
        <InviteField value={value} change={v => { setValue(v); setError(""); }}/>
        <input name="name" placeholder="Display name" aria-label="Display name" maxLength={80} required autoComplete="nickname"/>
      </> : <input name="code" key={mode} type="text" placeholder={label} aria-label={label} autoFocus required autoComplete="off" spellCheck={false} autoCapitalize="off"/>}
      <button className="mp-primary" disabled={busy || (invite && !pending)}>{invite ? "Join workspace" : recover ? "Recover and sign out other devices" : "Sign in"}</button>
      <button type="button" disabled={busy} onClick={() => switchTo("passkey")}>{invite ? "Sign in with an existing account" : "Back"}</button>
    </>}
    {error && <p role="alert">{error}</p>}
    {issue && !setup && <button type="button" disabled={busy} onClick={() => connected(pending)}>Retry connection</button>}
  </form></div>;
}

export function HostedAccount({ name, device, back, logout }: {
  name: string; device: string; back: () => void; logout: () => void;
}) {
  const [devices, setDevices] = useState<BrowserDevice[]>([]);
  const [keys, setKeys] = useState<Passkey[]>([]);
  const [code, setCode] = useState("");
  const [link, setLink] = useState<{ code: string; expiresAt: number }>();
  useEffect(() => {
    if (!link) return;
    const timeout = setTimeout(() => setLink(undefined), link.expiresAt - Date.now());
    return () => clearTimeout(timeout);
  }, [link]);
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    setConfirm("");
    try { await action(); }
    catch (e) { if (errorText(e) === "unauthorized") logout(); else setError(problem(e)); }
    finally { setBusy(false); }
  }
  useEffect(() => {
    void run(async () => {
      const [list, saved] = await Promise.all([
        hostedRequest<{ devices: BrowserDevice[] }>(device, "/devices"),
        hostedRequest<{ passkeys: Passkey[] }>(device, "/account/passkeys"),
      ]);
      setDevices(list.devices);
      setKeys(saved.passkeys);
    });
  }, [device]);
  return <div className="mp-screen"><div className="mp-card mp-roster" role="dialog" aria-label="Account and devices">
    <h2>{name}</h2>
    <p>{location.host}</p>
    <h3>Passkeys</h3>
    {keys.map(key => <div key={key.id} className="mp-member">
      <span>Added {new Date(key.createdAt).toLocaleString()}</span>
      <button disabled={busy} onClick={() => {
        if (confirm !== key.id) return setConfirm(key.id);
        void run(async () => setKeys((await hostedRequest<{ passkeys: Passkey[] }>(device, "/account/passkeys/" + key.id, "DELETE")).passkeys));
      }}>{confirm === key.id ? "Confirm removal" : "Remove"}</button>
    </div>)}
    <button disabled={busy} onClick={() => void run(async () => setKeys((await addKey(device)).passkeys))}>Add a passkey</button>
    <h3>Recovery code</h3>
    {code ? <Recovery value={code}/> : <>
      <p>Replacing the code disables your previous one.</p>
      <button disabled={busy} onClick={() => {
        if (confirm !== "replace") return setConfirm("replace");
        void run(async () => setCode((await hostedRequest<{ recovery: string }>(device, "/account/recovery", {})).recovery));
      }}>{confirm === "replace" ? "Confirm replacement" : "Replace recovery code"}</button>
    </>}
    <h3>Signed-in devices</h3>
    {link ? <>
      <p>On your other device, open {location.host} and select Use a device code. This code works once until {new Date(link.expiresAt).toLocaleTimeString()}.</p>
      <CopyValue label="Device code" value={link.code}/>
      <p>Anyone with this code can sign in as you. Never send it to another person.</p>
    </> : <button disabled={busy} onClick={() => void run(async () => {
      setLink(await hostedRequest(device, "/account/device-code", {}));
    })}>Link a device</button>}
    {devices.map(d => <div key={d.id} className="mp-member">
      <span>{d.name}{d.id === device && " (this device)"}
        {d.expiresAt && <p>Expires {new Date(d.expiresAt).toLocaleString()}</p>}</span>
      <button disabled={busy} aria-label={d.id === device ? "Sign out" : "Sign out " + d.name} onClick={() => void run(async () => {
        await hostedRequest(device, "/devices/" + d.id, "DELETE");
        if (d.id === device) logout();
        else setDevices(devices.filter(x => x.id !== d.id));
      })}>Sign out</button>
    </div>)}
    {error && <p role="alert">{error}</p>}
    <button onClick={back} disabled={busy}>Back</button>
  </div></div>;
}
