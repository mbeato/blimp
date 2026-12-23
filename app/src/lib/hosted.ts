// Only a public device ID reaches the renderer. This prevents one tab posting as
// another account after the origin's HttpOnly session cookie has changed.
export async function hostedRequest<T>(device: string, path: string, body?: object | "DELETE"): Promise<T> {
  const response = await fetch(path, {
    redirect: "error", credentials: "same-origin",
    method: body === "DELETE" ? "DELETE" : body ? "POST" : "GET",
    headers: { "Content-Type": "application/json", ...(device && { "X-Blimp-Device": device }) },
    body: body && body !== "DELETE" ? JSON.stringify(body) : undefined,
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "Unable to connect");
  return result;
}

export function invitationCode(value: string, origin: string) {
  const text = value.trim();
  const prefix = origin + "/#join=";
  const code = text.startsWith(prefix) ? text.slice(prefix.length) : text;
  return /^bc_inv_[0-9a-f]{64}$/.test(code) ? code : "";
}

// A link is a one-use invitation. Keep the fragment out of HTTP requests,
// referrers, persistent app state and the current history entry.
export function takeInvitation() {
  if (!location.hash.startsWith("#join=")) return "";
  const invite = invitationCode(location.hash.slice(6), location.origin);
  history.replaceState(null, "", location.pathname);
  return invite;
}
