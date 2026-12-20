import type { Conn } from "./api";

export type Execution = Conn & { destination: string; workspace: string; owner: string; dir: string };

// Only the native grant supplies connection details. A saved choice is an opaque
// reference to that grant, independent of the display name and forwarded port.
export async function executionGrants(data: string | null, user: string): Promise<Execution[]> {
  const grants: Execution[] = [];
  for (const record of data?.trim().split("\n\n") ?? []) {
    const [owner, workspace, token, home, port, destination = "Urby", ...extra] = record.split("\n");
    if (extra.length || owner !== user || !/^[a-f0-9-]{36}$/.test(workspace) || !/^[a-f0-9]{64}$/.test(token) ||
        !/^\/var\/lib\/[a-z0-9-]+\/blimp-dev$/.test(home) || !/^\d+$/.test(port) || +port <= 1024 || +port > 65535 ||
        !/^[a-zA-Z0-9 ._-]{1,48}$/.test(destination) || !destination.trim()) continue;
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([owner, workspace, token, home])));
    const id = Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, "0")).join("");
    grants.push({ owner, workspace, home, destination, id, base: "http://127.0.0.1:" + port,
      token, dir: home + "/work", privateSocket: true });
  }
  return grants.filter(g => !grants.some(other => other !== g && (other.token === g.token ||
    other.base === g.base || (other.workspace === g.workspace && other.destination === g.destination))));
}
