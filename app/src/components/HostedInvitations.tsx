import { useEffect, useState } from "react";
import { hostedRequest, invitationCode } from "../lib/hosted";
import { errorText } from "../lib/connection";

export function CopyValue({ value, label }: { value: string; label: string }) {
  const [result, setResult] = useState("");
  return <div className="mp-copy">
    <input readOnly aria-label={label} value={value} onFocus={e => e.target.select()}/>
    <button type="button" onClick={async e => {
      const input = e.currentTarget.previousElementSibling as HTMLInputElement;
      try {
        await navigator.clipboard.writeText(value);
        setResult("Copied");
      } catch { input.select(); setResult("Selected"); }
    }}>{result || "Copy"}</button>
  </div>;
}

type Invitation = { id: string; expiresAt: number; secret?: string };

export function InviteField({ value, change }: { value: string; change: (value: string) => void }) {
  const [info, setInfo] = useState<{ name: string; expiresAt: number }>();
  const [error, setError] = useState("");
  const invite = invitationCode(value, location.origin);
  useEffect(() => {
    let active = true;
    setInfo(undefined);
    setError("");
    if (invite) void hostedRequest<{ name: string; expiresAt: number }>("", "/invites/preview", { invite })
      .then(data => { if (active) setInfo(data); }).catch(e => { if (active) setError(errorText(e)); });
    return () => { active = false; };
  }, [invite]);
  return <>
    {info ? <div className="mp-member">
      <span><b>{info.name}</b><p>Expires {new Date(info.expiresAt).toLocaleString()}</p></span>
      <button type="button" onClick={() => change("")}>Change</button>
    </div> : <input placeholder="Invitation" aria-label="Invitation" required autoComplete="off" spellCheck={false}
      autoCapitalize="off" value={value} onChange={e => change(e.target.value)}/>}
    {error && <p role="alert">{error}</p>}
    {value.trim() && !invite && <p role="alert">Use an invitation link or code for {location.host}.</p>}
  </>;
}

export function Invitations({ device, workspace }: { device: string; workspace: string }) {
  const path = "/workspaces/" + workspace + "/invites";
  const [links, setLinks] = useState<Invitation[]>([]);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    void hostedRequest<{ invitations: Invitation[] }>(device, path)
      .then(data => { if (active) setLinks(data.invitations); })
      .catch(e => { if (active) setError(errorText(e)); })
      .finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, [path, device]);
  async function update(cancel?: string) {
    setBusy(true);
    setError("");
    try {
      if (cancel) {
        await hostedRequest(device, path + "/" + cancel, "DELETE");
        setLinks(links.filter(i => i.id !== cancel));
      } else {
        const fresh = await hostedRequest<Invitation>(device, path, {});
        setLinks([fresh, ...links.map(({ id, expiresAt }) => ({ id, expiresAt }))]);
      }
    } catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  }
  return <>
    <h3>Invitations</h3>
    <p>Each link works once for 24 hours. Anyone with it can join and read public channels and their history. Send it privately.</p>
    <button disabled={busy} onClick={() => void update()}>Create invitation</button>
    {links.map(link => <div key={link.id} className="mp-invite">
      {link.secret && <CopyValue label="Single-use invitation" value={location.origin + "/#join=" + link.secret}/>}
      <div className="mp-member">
        <div>{link.secret ? "New link" : "Pending invitation"}<p>Expires {new Date(link.expiresAt).toLocaleString()}</p></div>
        <button disabled={busy} onClick={() => void update(link.id)}>Revoke</button>
      </div>
    </div>)}
    {error && <p role="alert">{error}</p>}
  </>;
}
