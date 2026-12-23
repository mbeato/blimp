import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { errorText } from "../lib/connection";

// The native shell owns the profiles. This list contains origins only.
export const listSites = () => invoke<string[]>("list_installations");

export function BlimpSites() {
  const [sites, setSites] = useState<string[]>([]);
  const [address, setAddress] = useState("");
  const [forget, setForget] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function reload() {
    try { setSites(await listSites()); }
    catch (e) { setError(errorText(e)); }
  }
  useEffect(() => {
    void reload();
    window.addEventListener("focus", reload);
    return () => window.removeEventListener("focus", reload);
  }, []);
  async function change(origin: string, remove = false) {
    setBusy(true);
    setError("");
    try {
      await invoke(remove ? "forget_installation" : "open_installation", { origin });
      if (!remove) setAddress("");
      setForget("");
      await reload();
    } catch (e) { setError(errorText(e)); }
    finally { setBusy(false); }
  }
  return <section className="blimp-sites" aria-label="Blimp sites">
    <h4>Blimp sites</h4>
    <p className="dialog-note">Each site opens in its own window with a separate login. Your SSH servers and AI accounts stay private.</p>
    {sites.map(origin => <div className="site-row" key={origin}>
      <button type="button" className="site-open" disabled={busy} onClick={() => void change(origin)}>{origin}</button>
      <button type="button" disabled={busy} onClick={() => setForget(origin)}>Forget</button>
      {forget === origin && <div className="site-confirm">
        <p>Close this site and remove its saved login and drafts from this computer? Your account stays on the server.</p>
        <button type="button" disabled={busy} onClick={() => setForget("")}>Cancel</button>
        <button type="button" disabled={busy} onClick={() => void change(origin, true)}>Forget site</button>
      </div>}
    </div>)}
    <form className="site-row" onSubmit={e => { e.preventDefault(); if (!busy) void change(address.trim()); }}>
      <input type="url" aria-label="Blimp site address" placeholder="https://blimp.example.org" spellCheck={false}
        autoComplete="off" required value={address} onChange={e => { setAddress(e.target.value); setError(""); }}/>
      <button className="primary" disabled={busy || !address.trim()}>Open site</button>
    </form>
    {error && <p className="dialog-error" role="alert">{error}</p>}
  </section>;
}
