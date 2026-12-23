import { strict as assert } from "node:assert";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, connect } from "node:net";
import { parseZmxList } from "../src/sessions";

export function machine(dir: string, port?: number, workspace?: string, owner?: string, entry = "src/main.ts") {
  const home = dir + "/blimp-dev";
  const sock = home + "/daemon/blimpd.sock";
  const env = { HOME: home, PATH: home + ":/usr/bin:/bin", ZMX_DIR: dir + "/z", SHELL: home + "/login",
    BLIMPD_SOCKET: sock, ...(port && { BLIMP_PROJECT_PORT: String(port), BLIMP_PROJECT_OWNER: owner, BLIMP_PROJECT_WORKSPACE: workspace }) };
  const proxy = createServer(client => {
    const daemon = connect(sock);
    client.on("error", () => daemon.destroy());
    daemon.on("error", () => client.destroy());
    daemon.pipe(client).pipe(daemon);
  });
  const start = () => Bun.spawn([process.execPath, entry, "serve"], { env, stderr: "inherit" });
  let daemon: ReturnType<typeof start> | undefined;
  async function open() {
    for (const name of ["work", ".codex", "daemon"]) mkdirSync(home + "/" + name, { recursive: true, mode: 0o700 });
    writeFileSync(home + "/daemon/config.json", '{"names":false,"siblings":false}');
    writeFileSync(home + "/.codex/auth.json", "{}");
    writeFileSync(home + "/login", '#!/bin/sh\nexec /bin/bash --noprofile --norc "$@"\n', { mode: 0o700 });
    copyFileSync("collaboration/project-codex.py", home + "/codex");
    chmodSync(home + "/codex", 0o700);
    symlinkSync(Bun.which("zmx")!, home + "/zmx");
    daemon = start();
    for (let i = 0; i < 100 && !existsSync(sock); i++) await Bun.sleep(50);
    assert.ok(existsSync(sock));
    await new Promise<void>(ok => proxy.listen(0, "127.0.0.1", ok));
    const address = proxy.address();
    assert.ok(address && typeof address !== "string");
    return { home, port: address.port, token: readFileSync(home + "/daemon/token", "utf8").trim() };
  }
  async function stop() {
    daemon?.kill();
    await daemon?.exited;
    daemon = undefined;
  }
  async function close() {
    proxy.close();
    await stop();
    const names = parseZmxList(Bun.spawnSync(["zmx", "list"], { env }).stdout.toString()).map(s => s.name);
    if (names.length) Bun.spawnSync(["zmx", "kill", ...names, "--force"], { env });
  }
  return { open, stop, close, restart() { daemon = start(); } };
}
