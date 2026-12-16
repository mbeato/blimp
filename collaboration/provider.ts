import { existsSync } from "node:fs";
import { createConnection } from "node:net";
import type { Provider } from "./turns";

// Only root provisions these sockets. Neither the client nor a workspace role
// supplies a path, a daemon credential, a session name or a command.
export const urbyCodex: Provider = (workspace, user) => {
  const path = "/run/blimp-turns/" + workspace + "-" + user;
  if (!existsSync(path)) return;
  return input => new Promise((resolve, reject) => {
    const socket = createConnection(path);
    let reply = "";
    socket.setTimeout(180000, () => socket.destroy(new Error()));
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.end(JSON.stringify(input) + "\n"));
    socket.on("data", chunk => { reply += chunk; });
    socket.on("error", reject);
    socket.on("end", () => reply.trim() ? resolve(reply) : reject(new Error()));
  });
};
