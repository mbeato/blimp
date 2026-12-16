import { createHmac } from "node:crypto";

// A fresh key per publication authenticates the selector's ordered observations.
// The forwarding process receives the MAC, never the key.
export function signStatus(key: string, seq: number, result: string) {
  return createHmac("sha256", key).update(JSON.stringify([seq, result])).digest("hex");
}
