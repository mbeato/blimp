import { createConnection } from "node:net";
import { existsSync } from "node:fs";
import { HttpError } from "./store";

type Access = { state: "unavailable" | "ready" | "login"; code?: string; url?: string };
export type BrowserApp = {
  dir: string;
  codex: (workspace: string, user: string, start: boolean) => Promise<Access>;
};

// Only the built React entry point and hashed assets are public. Never serve
// a checkout, a source map, a directory listing or files beside the bundle.
export async function browserAsset(dir: string, path: string) {
  if (path !== "/app" && !/^\/assets\/[\w.-]+\.(js|css|svg|png|woff2)$/.test(path))
    throw new HttpError(404, "not found");
  const file = Bun.file(dir + (path === "/app" ? "/index.html" : path));
  if (!await file.exists()) throw new HttpError(404, "not found");
  return new Response(file, { headers: {
    "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; font-src 'self' data:; worker-src 'self' blob:; connect-src 'self' ws://127.0.0.1:*; object-src 'none'; frame-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  } });
}

// Dedicated socket, separate from both the private daemon and the turn worker.
// No request body or browser-supplied identity is forwarded to the login process.
export const browserCodex: BrowserApp["codex"] = async (workspace, user, start) => {
  const path = "/run/blimp-turns/" + workspace + "-" + user + ".login";
  if (!existsSync(path)) return { state: "unavailable" };
  try {
    const raw = await new Promise<string>((resolve, reject) => {
      const socket = createConnection(path);
      let result = "";
      socket.setTimeout(12000, () => socket.destroy(new Error()));
      socket.on("connect", () => socket.end(start ? "login\n" : "status\n"));
      socket.on("data", chunk => { result += chunk; });
      socket.on("error", reject);
      socket.on("end", () => resolve(result));
    });
    const { state, code, url } = JSON.parse(raw);
    if (state === "ready") return { state };
    if (!start && state === "login") return { state };
    if (start && typeof code === "string" && /^[A-Za-z0-9-]{4,24}$/.test(code) &&
        typeof url === "string" && new URL(url).origin === "https://auth.openai.com")
      return { state: "login", code, url };
  } catch { /* Do not expose worker errors or device credentials. */ }
  throw new HttpError(503, "Codex sign-in unavailable. Check for an existing sign-in or try again shortly.");
};
