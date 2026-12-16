// Untrusted forwarder. No filesystem inputs, device profile, session name or daemon access.
import { createInterface } from "node:readline";

async function forward(origin: string) {
  const url = new URL(origin);
  if (url.origin !== origin || url.protocol !== "http:" || url.hostname !== "127.0.0.1") throw new Error();
  url.protocol = "ws:";
  url.pathname = "/forward";
  let ws: WebSocket | undefined;
  try {
    for await (const line of createInterface({ input: process.stdin })) {
      const frame = JSON.parse(line);
      if (frame.ticket) {
        ws?.close();
        ws = new WebSocket(url, { headers: { Authorization: "Bearer " + frame.ticket } });
        await new Promise<void>((resolve, reject) => {
          ws!.onopen = () => resolve();
          ws!.onerror = () => reject();
        });
      } else if (ws?.readyState === WebSocket.OPEN) ws.send(line);
    }
  } finally { ws?.close(); }
}

forward(process.argv[2]).catch(() => {
  console.error("Forwarding stopped.");
  process.exitCode = 1;
});
