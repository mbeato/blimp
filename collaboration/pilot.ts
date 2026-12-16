import { browserCodex } from "./browser";
import { urbyCodex } from "./provider";
// Administrator entry point. Never print device credentials or write normal client profiles.
import { existsSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Store } from "./store";
import { serveCollaboration } from "./server";

const [command, directory, arg, space, output] = process.argv.slice(2);
const credential = command === "device" ? space : command === "init" ? output : undefined;
const local = command === "start";
const dir = local ? join(homedir(), ".local/share/blimp-dev/pilot") : directory;
if (!local && (!dir || !arg || !["init", "device", "serve", "bind"].includes(command) ||
    (["init", "bind"].includes(command) && !space)))
  throw new Error("pilot.ts start | init DIR NAME SPACE [CREDENTIAL] | device DIR USER-ID [CREDENTIAL] | bind DIR USER-ID NEW-FILE | serve DIR PORT [APP-DIR]");
const store = new Store(dir);
if ((local && !store.initialized()) || command === "init" || command === "device") {
  if (!credential && !process.stdout.isTTY) throw new Error("Use a private terminal for enrollment");
  let id = arg;
  if (command !== "device") {
    const owner = store.bootstrap(local ? "Alex" : arg, local ? "Flight club" : space);
    store.revokeDevice(store.authenticate(owner.token), owner.device.id);
    id = owner.user.id;
  }
  const code = store.enroll(id);
  if (credential) writeFileSync(credential, code, { mode: 0o600, flag: "wx" });
  else console.log("Account", id, "\nChoose Use a device code within 10 minutes.", code);
}
if (command === "bind") {
  if (existsSync(space)) throw new Error("Choose a new binding file");
  writeFileSync(space, JSON.stringify(store.bindDeveloper(arg)), { mode: 0o600, flag: "wx" });
}
if (local || command === "serve") {
  const port = local ? 17428 : Number(arg);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid port");
  const server = serveCollaboration(store, port, true, local ? undefined : urbyCodex,
    !local && space ? { dir: space, codex: browserCodex } : undefined);
  console.log(server.url.origin);
  async function stop() {
    await server.stop(true);
    store.close();
    process.exit();
  }
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
} else store.close();
