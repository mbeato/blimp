import { invoke } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";

type Client = typeof import("../MultiplayerApp");
type Connection = { status: string; client?: Client; key?: string };

// A window never starts a second transport. The native command reuses a healthy
// child across windows and starts a fresh one only after the old one exits.
export function useUrby(enabled: boolean) {
  const [connection, setConnection] = useState<Connection>();
  useEffect(() => {
    if (!enabled) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    let last = "";
    async function check() {
      try {
        const ports = await invoke<[number, number]>("urby_connection", { enabled: true });
        if (stopped) return;
        const key = ports.join("-");
        if (last !== key) {
          const client = await import("../MultiplayerApp");
          if (stopped) return;
          client.setUrbyPorts(ports);
          setConnection({ status: "Connected to Urby", client, key });
          last = key;
        }
      } catch (error) {
        if (stopped) return;
        last = "";
        setConnection({ status: typeof error === "string" ? error : "Urby is offline. Retrying automatically." });
      }
      timer = setTimeout(check, 5000);
    }
    void check();
    return () => {
      stopped = true;
      clearTimeout(timer);
      setConnection(undefined);
      void invoke("urby_connection", { enabled: false }).catch(() => {});
    };
  }, [enabled]);
  return enabled ? connection ?? { status: "Connecting to Urby…" } : undefined;
}
