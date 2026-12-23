import { HttpError } from "./store";

export type Instance = { name: string; origin: string };

export function instanceConfig(name: string, address: string) {
  const url = new URL(address);
  if (url.protocol !== "https:" || address !== url.origin || !name.trim() || name.length > 80 || /[\x00-\x1f]/.test(name))
    throw new Error("Expected a name and canonical HTTPS origin");
  return { name: name.trim(), origin: url.origin };
}

// Keep the browser listener independent of desktop, publisher and worker routes.
// The store still checks each device, workspace and channel grant.
export function checkHosted(req: Request, url: URL, instance: Instance, eventTicket?: string) {
  const origin = req.headers.get("origin");
  const { pathname: path, search } = url;
  const events = /^\/workspaces\/[^/]+\/events$/.test(path);
  const upgrade = req.headers.has("upgrade");
  if (req.headers.get("host") !== new URL(instance.origin).host ||
      ((origin !== null || req.method !== "GET" || upgrade) && origin !== instance.origin))
    throw new HttpError(403, "Wrong origin");
  if (search && !(/^\/workspaces\/[^/]+\/channels\/[^/]+\/messages$/.test(path) && /^\?after=\d+$/.test(search)))
    throw new HttpError(404, "not found");
  if (upgrade || eventTicket) {
    if (req.method === "GET" && events && upgrade && eventTicket) return;
    throw new HttpError(404, "not found");
  }
  const resource = path.replace(/^\/workspaces\/[^/]+\//, "");
  const workspace = resource !== path;
  switch (req.method) {
    case "GET":
      if (["/", "/app", "/health", "/devices", "/me", "/account/passkeys"].includes(path) || path.startsWith("/assets/")) return;
      if (workspace && /^(people|invites|channels|threads|channels\/[^/]+\/messages)$/.test(resource)) return;
      break;
    case "POST":
      if (["/invites/redeem", "/invites/preview", "/devices/redeem", "/me/join", "/workspaces"].includes(path)) return;
      if (["/auth/options", "/auth/sign-in", "/auth/recover", "/account/recovery", "/account/device-code",
        "/account/passkeys/options", "/account/passkeys"].includes(path)) return;
      if (workspace && /^(events|invites|channels|channels\/[^/]+\/(messages|read|visibility)|threads(\/[^/]+(\/read)?)?)$/.test(resource)) return;
      break;
    case "DELETE":
      if (/^\/account\/passkeys\/[\w-]+$/.test(path)) return;
      if (/^\/devices\/[^/]+$/.test(path) || (workspace && /^(members|invites)\/[^/]+$/.test(resource))) return;
      break;
  }
  if (workspace && ["POST", "DELETE"].includes(req.method) && /^(channels|threads)\/[^/]+\/participants\/[^/]+$/.test(resource)) return;
  throw new HttpError(404, "not found");
}
