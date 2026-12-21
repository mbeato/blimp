// Files under the home folder: list, read, write, download, upload, and the file list for quick open.
// Every path is checked after following symlinks, so a link can't lead outside home.

import { link, lstat, open, readdir, rename, rm, stat, unlink } from "node:fs/promises";
import {
  chmodSync,
  constants,
  type Dirent,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
    public extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

let cachedRawHome: string | undefined;
let cachedRealHome: string | undefined;

export function realHome(): string {
  const raw = homedir();
  if (raw !== cachedRawHome || cachedRealHome === undefined) {
    cachedRealHome = realpathSync(raw);
    cachedRawHome = raw;
  }
  return cachedRealHome;
}

const inside = (p: string, home: string) => p === home || p.startsWith(home === "/" ? "/" : home + "/");

// The real path for `path`, or 403. A path that doesn't exist yet is allowed when its parent is inside.
export function guard(path: string | null, home = realHome()): string {
  if (!path || !isAbsolute(path)) throw new HttpError(400, "path must be absolute");
  const abs = resolve(path);
  let real: string;
  try {
    real = realpathSync(abs);
  } catch {
    // Doesn't exist, or a broken symlink. The name must not exist at all: a dangling link
    // would otherwise be written through to wherever it points.
    if (lstatExists(abs)) throw new HttpError(403, "outside your home folder");
    try {
      real = join(realpathSync(dirname(abs)), basename(abs));
    } catch {
      throw new HttpError(403, "outside your home folder");
    }
  }
  if (!inside(real, home)) throw new HttpError(403, "outside your home folder");
  return real;
}

function lstatExists(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

// The socket folder, the same formula as sessions.ts's blimpDir(). Duplicated only to keep this
// module out of the import cycle (sessions → kinds → files); a test pins the two together.
export function socketDir(): string {
  return dirname(process.env.BLIMPD_SOCKET || join(homedir(), ".blimp", "blimpd.sock"));
}

// A path resolved the way guard() resolves its result: the real path, or — for a file that
// doesn't exist yet — its folder's real path with the name on.
function realPath(p: string): string {
  try {
    return realpathSync(p);
  } catch {}
  try {
    return join(realpathSync(dirname(p)), basename(p));
  } catch {
    return resolve(p);
  }
}

type DirStamp = { dev: number; ino: number; size: number; nlink: number; mtimeMs: number; ctimeMs: number } | null;

const RACY_MS = 50;

function statDir(p: string): DirStamp {
  try {
    const st = statSync(p);
    return { dev: st.dev, ino: st.ino, size: st.size, nlink: st.nlink, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs };
  } catch {
    return null;
  }
}

function sameStamp(a: DirStamp, b: DirStamp): boolean {
  if (a === null || b === null) return a === b;
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.nlink === b.nlink && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

// A path as a Mac's disk compares it: there letter case doesn't count, so ~/.blimp/ACCOUNTS is the saved
// logins' folder even before it exists, when realpath can't give a name's true case. Upper then lower,
// because the disk also takes ſ for s and K (Kelvin) for k. Elsewhere the path as it is.
const caseless = (p: string, platform: string) => (platform === "darwin" ? p.toUpperCase().toLowerCase() : p);

type SecretCache = {
  stamps: DirStamp[];
  safe: boolean;
  paths: string[];
  darwinPaths: string[];
};

const secretCache = new Map<string, SecretCache>();

function resolveSecretCache(home: string, dir: string): SecretCache {
  const key = `${home}\0${dir}`;
  const parents = [home, join(home, ".config"), join(home, ".config", "zai"), dir, join(dir, "browser")];
  const now = Date.now();
  const stamps = parents.map(statDir);
  const cached = secretCache.get(key);
  if (cached && cached.safe && stamps.every((s, i) => sameStamp(s, cached.stamps[i]))) return cached;

  const raw = [
    join(dir, "token"),
    join(dir, "phone-token"),
    join(dir, "channel-projects.json"),
    join(dir, "channel-projects.json.tmp"),
    join(dir, "browser", "key"),
    join(dir, "apns.p8"),
    join(dir, "apns.p8.tmp"),
    join(dir, "reddit.json"),
    join(dir, "reddit.json.tmp"),
    join(dir, "integrations.json"),
    join(dir, "integrations.json.tmp"),
    join(dir, ".integrations.lock"),
    join(dir, "oauth-pending.json"),
    join(dir, "oauth-pending.json.tmp"),
    join(dir, ".oauth-pending.lock"),
    join(dir, "whiteboard.json"),
    join(dir, "whiteboard.json.tmp"),
    join(home, ".config", "zai", "key"),
    join(dir, "secrets"),
    join(dir, "accounts"),
    join(home, ".signin"),
  ];
  let hasSymlink = false;
  for (const p of raw) {
    try {
      if (lstatSync(p).isSymbolicLink()) {
        hasSymlink = true;
        break;
      }
    } catch {}
  }
  const paths = raw.map(realPath);
  const darwinPaths = paths.map((s) => caseless(s, "darwin"));
  // Only cache across calls once every existing parent folder is past the filesystem's coarse timestamp
  // window and none of the secret paths themselves are symlinks (whose target could shift elsewhere).
  const settled = stamps.every((s) => s === null || now - Math.max(s.mtimeMs, s.ctimeMs) >= RACY_MS);
  const entry: SecretCache = { stamps, safe: settled && !hasSymlink, paths, darwinPaths };
  if (secretCache.size > 64) secretCache.clear();
  secretCache.set(key, entry);
  return entry;
}

// blimp's own key files: the daemon's token, the phone's token, the browser gate's key, the push key and
// the Reddit key (all beside the socket), the model key, the folder of secrets given to sessions (secrets.ts),
// and the folder of saved Claude logins (accounts/store.ts).
// No fs route may serve, replace, or archive them: a client holding one token — the phone's —
// must not read or plant another (the Mac's), so `blimpd pair --revoke` stays final.
// Also the sign-in tool's store folder (~/.signin), a separate program's: the logins it types into pages.
export function secretPaths(home = realHome(), dir = socketDir()): string[] {
  return [...resolveSecretCache(home, dir).paths];
}

// One of those key files, anything in the secrets folder or the sign-in store, or a folder that holds one.
function ownFile(path: string, home: string, dir: string, platform: string): boolean {
  const real = caseless(path, platform);
  const slash = real === "/" ? "" : "/";
  const cached = resolveSecretCache(home, dir);
  const list = platform === "darwin" ? cached.darwinPaths : cached.paths;
  if (list.some((s) => s === real || s.startsWith(real + slash) || real.startsWith(s + "/"))) return true;
  const realDir = caseless(realPath(dir), platform);
  const prefix = realDir === "/" ? "/" : realDir + "/";
  if (real.startsWith(prefix)) {
    const rel = real.slice(prefix.length);
    if (!rel.includes("/") && (/^\.oauth-refresh-.+\.lock(?:\.reap)?$/i.test(rel) || /^\.(?:integrations|oauth-pending)\.lock\.reap$/i.test(rel))) {
      return true;
    }
  }
  return false;
}

// guard() for the routes that read or write one file: inside home, and never one of those key
// files, anything in the secrets folder, nor a folder that holds one (a folder download would archive it).
export function guardFile(path: string | null, home = realHome(), dir = socketDir(), platform: string = process.platform): string {
  const real = guard(path, home);
  if (ownFile(real, home, dir, platform)) throw new HttpError(403, "that's one of blimp's own files");
  return real;
}

// For rename, move and delete, which act on a name itself: its folder's real path with the name on.
// A symlink is renamed or deleted as a link, never what it points to. Inside home and never home
// itself (its folder is outside), nor blimp's own files, blimpd's socket, a folder that holds one
// (home, ~/.blimp, ~/.config), anything in the secrets folder, or a link to one of those.
export function guardEntry(path: string | null, home = realHome(), dir = socketDir(), platform: string = process.platform): string {
  if (!path || !isAbsolute(path)) throw new HttpError(400, "path must be absolute");
  const abs = resolve(path);
  if (abs === "/") throw new HttpError(403, "outside your home folder");
  const real = join(guard(dirname(abs), home), basename(abs));
  if (real === home) throw new HttpError(403, "that's your home folder");
  // Also through a link: a ~/.blimp that is itself a link to the real folder.
  if (ownFile(real, home, dir, platform) || ownFile(realPath(real), home, dir, platform)) throw new HttpError(403, "that's one of blimp's own files");
  // Nor blimpd's socket: with it gone or moved, no new connection gets in (the Mac's, the phone's)
  // until blimpd restarts. Only here: reading it is harmless, so guardFile doesn't check it.
  const sock = caseless(realPath(join(dir, basename(process.env.BLIMPD_SOCKET || "blimpd.sock"))), platform);
  if (caseless(real, platform) === sock || caseless(realPath(real), platform) === sock) throw new HttpError(403, "that's one of blimp's own files");
  return real;
}

// The folders no listing shows the inside of: the secrets folder and the saved logins' folder, as
// caseless() has them.
const unlisted = (dir: string, platform: string) => [join(dir, "secrets"), join(dir, "accounts")].map((p) => caseless(realPath(p), platform));

// guard() for the routes that list a folder (/fs/list, /fs/files): not the secrets folder, the saved
// logins' folder, nor one in them, so a secret's name isn't listed through them either. A folder that
// holds them still lists.
export function guardList(path: string | null, home = realHome(), dir = socketDir(), platform: string = process.platform): string {
  const real = guard(path, home);
  const r = caseless(real, platform);
  if (unlisted(dir, platform).some((u) => r === u || r.startsWith(u + "/"))) throw new HttpError(403, "that's one of blimp's own files");
  return real;
}

const ms = (t: number) => Math.floor(t);

export type Entry = { name: string; kind: "file" | "dir"; size: number; mtime: number };

const compareEntries = (a: Entry, b: Entry) => (a.kind === b.kind ? (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) : a.kind === "dir" ? -1 : 1);

export function listDir(path: string): { path: string; entries: Entry[] } {
  const entries: Entry[] = [];
  for (const name of readdirSync(path)) {
    let st;
    try {
      st = statSync(join(path, name)); // follows symlinks; broken ones throw and are skipped
    } catch {
      continue;
    }
    entries.push({ name, kind: st.isDirectory() ? "dir" : "file", size: st.size, mtime: ms(st.mtimeMs) });
  }
  entries.sort(compareEntries);
  return { path, entries };
}

const LIST_CONCURRENCY = 64;

// Non-blocking directory listing with bounded stat concurrency so large folders (e.g. node_modules)
// never stall active terminal WebSockets. Matches listDir's output and sorting exactly.
export async function listDirAsync(path: string): Promise<{ path: string; entries: Entry[] }> {
  const names = await readdir(path);
  const entries: Entry[] = [];
  for (let i = 0; i < names.length; i += LIST_CONCURRENCY) {
    const batch = names.slice(i, i + LIST_CONCURRENCY);
    const stats = await Promise.all(
      batch.map((name) =>
        stat(join(path, name)).then(
          (st): Entry => ({ name, kind: st.isDirectory() ? "dir" : "file", size: st.size, mtime: ms(st.mtimeMs) }),
          () => null, // broken symlinks or vanished entries are skipped, matching listDir
        ),
      ),
    );
    for (const entry of stats) if (entry) entries.push(entry);
  }
  entries.sort(compareEntries);
  return { path, entries };
}

const MAX_READ = 50 * 1024 * 1024;

const types: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  ico: "image/x-icon",
  bmp: "image/bmp",
  pdf: "application/pdf",
  md: "text/markdown; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  json: "application/json",
  html: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
};

export const contentType = (path: string) => types[extname(path).slice(1).toLowerCase()] ?? "application/octet-stream";

// Reject links in every component at open time, even if a temporary folder is replaced.
async function openTempImage(path: string) {
  const flags = constants.O_RDONLY | constants.O_NONBLOCK;
  if (process.platform === "darwin") {
    // Darwin's O_NOFOLLOW_ANY isn't exposed by node:fs. /tmp itself links to /private/tmp.
    const O_NOFOLLOW_ANY = 0x20000000;
    return open("/private" + path, flags | O_NOFOLLOW_ANY);
  }

  // Linux: open each child relative to the pinned parent directory.
  let parent;
  let dir = "/tmp";
  try {
    for (const part of path.slice("/tmp/".length).split("/").slice(0, -1)) {
      const child = await open(join(dir, part), flags | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      await parent?.close();
      parent = child;
      dir = "/proc/self/fd/" + parent.fd;
    }
    return await open(join(dir, basename(path)), flags | constants.O_NOFOLLOW);
  } finally {
    await parent?.close();
  }
}

// Keep this read-only exception out of guardFile. Check and read the same descriptor.
export async function tempChatImage(path: string | null): Promise<Response> {
  if (process.platform === "darwin" && path?.startsWith("/private/tmp/")) path = path.slice("/private".length);
  if (!path?.startsWith("/tmp/") || path.includes("\0") || resolve(path) !== path || !/\.(png|jpe?g|gif|webp)$/i.test(path)) {
    throw new HttpError(400, "expected an image under /tmp");
  }
  const file = await openTempImage(path).catch((e) => {
    if (e.code === "ELOOP" || e.code === "ENOTDIR") throw new HttpError(403, "image links are not allowed");
    throw e;
  });
  try {
    const st = await file.stat();
    if (!st.isFile() || st.uid !== process.getuid!() || st.nlink !== 1) throw new HttpError(403, "not your screenshot");
    if (st.size > MAX_READ) throw new HttpError(413, "file is over 50 MB");
    const data = Buffer.alloc(st.size);
    const { bytesRead } = await file.read(data, 0, st.size, 0);
    const type = contentType(path);
    const valid =
      (type === "image/png" && data.toString("hex", 0, 8) === "89504e470d0a1a0a") ||
      (type === "image/jpeg" && data.toString("hex", 0, 3) === "ffd8ff") ||
      (type === "image/gif" && /^GIF8[79]a/.test(data.toString("latin1", 0, 6))) ||
      (type === "image/webp" && data.toString("latin1", 0, 4) === "RIFF" && data.toString("latin1", 8, 12) === "WEBP");
    if (!valid || bytesRead !== st.size) throw new HttpError(415, "invalid screenshot");
    return new Response(data, { headers: { "Content-Type": type, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
  } finally {
    await file.close();
  }
}

export function readFile(path: string): Response {
  const st = statSync(path);
  if (st.isDirectory()) throw new HttpError(400, "that's a folder");
  if (st.size > MAX_READ) throw new HttpError(413, "file is over 50 MB");
  return new Response(Bun.file(path), {
    headers: {
      "Content-Type": contentType(path),
      "X-Blimp-Mtime": String(ms(st.mtimeMs)),
      "Access-Control-Expose-Headers": "X-Blimp-Mtime",
    },
  });
}

// Writes through a temp file and a rename, so Claude or a watcher never sees half a file.
// With baseMtime, refuses if the file changed since the app read it.
export function writeFile(path: string, body: Uint8Array, baseMtime?: number): { mtime: number } {
  // A new file gets whatever the umask allows, as any editor would make it.
  let mode: number | undefined;
  if (existsSync(path)) {
    const st = statSync(path);
    if (st.isDirectory()) throw new HttpError(400, "that's a folder");
    if (baseMtime !== undefined && ms(st.mtimeMs) !== baseMtime)
      throw new HttpError(409, "changed on the server", { mtime: ms(st.mtimeMs) });
    mode = st.mode & 0o7777;
  }
  const tmp = join(dirname(path), `.${basename(path)}.blimp-${process.pid}-${Date.now()}.tmp`);
  try {
    writeFileSync(tmp, body, { mode: mode ?? 0o666, flag: "wx" });
    if (mode !== undefined) chmodSync(tmp, mode); // keep the original's mode: the umask may have taken bits off
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  return { mtime: ms(statSync(path).mtimeMs) };
}

// New, empty, for the files pane's "New folder" and "New file". Never over something that exists.
export function makeDir(path: string): { path: string } {
  try {
    mkdirSync(path);
  } catch (e: any) {
    if (e?.code === "EEXIST") throw new HttpError(409, "that name is taken");
    throw e;
  }
  return { path };
}

export function createFile(path: string): { path: string; mtime: number } {
  try {
    writeFileSync(path, "", { flag: "wx" });
  } catch (e: any) {
    if (e?.code === "EEXIST") throw new HttpError(409, "that name is taken");
    throw e;
  }
  return { path, mtime: ms(statSync(path).mtimeMs) };
}

// A rename, or a move into another folder (the files pane's rename and drag). Never over something
// that's there (409), nor a folder into itself (400). Parent folders aren't made: `to`'s must exist.
// A file goes by a hard link, which fails if the name was taken meanwhile, as an upload does, then
// the old name is removed. A folder or a link can't be hard linked, so it is checked, then renamed:
// rename replaces only an empty folder (or a file, for a link) made at `to` between the two steps,
// and only your own programs could do that.
export async function renameEntry(from: string, to: string): Promise<{ path: string }> {
  if (to === from) throw new HttpError(409, "that name is taken");
  if (to.startsWith(from + "/")) throw new HttpError(400, "can't move a folder into itself");
  const src = await lstat(from); // 404 if it's gone
  const there = await lstat(to).catch(() => null);
  // The same file under another case on a case-insensitive disk (a Mac's): readme → README.
  const sameFile = !!there && there.ino === src.ino && there.dev === src.dev;
  if (there && !sameFile) throw new HttpError(409, "that name is taken");
  try {
    if (src.isFile() && !sameFile) {
      await link(from, to);
      await unlink(from);
    } else await rename(from, to);
  } catch (e: any) {
    if (e?.code === "EEXIST") throw new HttpError(409, "that name is taken");
    if (e?.code === "EXDEV") throw new HttpError(400, "can't move to another disk");
    throw e;
  }
  return { path: to };
}

// A file, a link, or a folder with everything in it. Links inside aren't followed.
export async function deleteEntry(path: string): Promise<void> {
  await lstat(path); // 404 if it's gone
  await rm(path, { recursive: true });
}

const MAX_FILES = 20_000;

// For ⌘P. In a git repo, git's own list (respects .gitignore). Otherwise a walk that skips the usual noise.
// Never anything in the secrets folder or the saved logins' folder, as guardList: a root above them
// would list their names. Async, so a big repo doesn't stall every open terminal while git or the walk runs.
export async function listFiles(root: string, dir = socketDir(), platform: string = process.platform): Promise<{ files: string[]; truncated: boolean }> {
  const hide = unlisted(dir, platform);
  const files = ((await gitFiles(root)) ?? (await walk(root))).filter((f) => !hide.some((u) => inside(caseless(join(root, f), platform), u)));
  return files.length > MAX_FILES ? { files: files.slice(0, MAX_FILES), truncated: true } : { files, truncated: false };
}

async function gitFiles(root: string): Promise<string[] | undefined> {
  try {
    // core.fsmonitor=false: a repo's config can't make this run a program.
    const p = Bun.spawn(
      ["git", "-c", "core.fsmonitor=false", "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
      { cwd: root, stdin: "ignore", stdout: "pipe", stderr: "ignore" },
    );
    const out = await new Response(p.stdout).text();
    if ((await p.exited) !== 0) return;
    return [...new Set(out.split("\0").filter(Boolean))];
  } catch {
    return; // no git installed
  }
}

async function walk(root: string): Promise<string[]> {
  const out: string[] = [];
  const stack = [root];
  while (stack.length && out.length <= MAX_FILES) {
    const dir = stack.pop()!;
    let ents: Dirent[];
    try {
      ents = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of ents) {
      const p = join(dir, e.name);
      // Symlinked folders aren't followed: they can loop or lead outside home.
      if (e.isDirectory()) {
        if (e.name !== "node_modules" && !e.name.startsWith(".")) stack.push(p);
      } else out.push(relative(root, p));
    }
  }
  return out.sort();
}

const attachment = (name: string) => `attachment; filename*=UTF-8''${encodeURIComponent(name)}`;

// Whether tar's exit code means the archive has files missing. GNU tar: 2 (a file it couldn't read);
// its 1 is "a file changed while read", which is kept. A Mac's tar exits 1 for a file it couldn't
// read and 0 for one that changed, so there any code but 0 fails.
export const tarFailed = (code: number, platform: string = process.platform) => code > (platform === "darwin" ? 0 : 1);

// A file as it is, of any size (streamed), or a folder as <name>.tar.gz made on the fly. tar
// stores symlinks as links and never follows them, so nothing outside home is read.
// signal: the request's, so a cancelled download stops tar.
export function download(path: string, signal: AbortSignal): Response {
  const st = statSync(path);
  const name = basename(path);
  if (st.isDirectory()) {
    // On a Mac: the system's tar by its full path, told not to add a ._ file beside each file that
    // has extended attributes. The name goes as ./<name>: a Mac's tar reads a name that starts with @
    // as "copy the entries of this archive", even after --.
    const mac = process.platform === "darwin";
    const tar = Bun.spawn([mac ? "/usr/bin/tar" : "tar", "-czf", "-", "-C", dirname(path), "--", mac ? `./${name}` : name], {
      stdout: "pipe",
      stderr: "ignore",
      stdin: "ignore",
      ...(mac && { env: { ...process.env, COPYFILE_DISABLE: "1" } }),
    });
    signal.addEventListener("abort", () => tar.kill());
    // The status went out with the first bytes, so a tar that fails part way (a file it couldn't
    // read) breaks the stream instead, and the app shows the download as failed rather than saving
    // an archive with files missing (tarFailed).
    const out = tar.stdout.getReader();
    const body = new ReadableStream<Uint8Array>({
      async pull(c) {
        const { done, value } = await out.read();
        if (!done) return c.enqueue(value);
        const code = await tar.exited;
        if (tarFailed(code)) c.error(new Error(`tar exited with ${code}`));
        else c.close();
      },
      cancel: () => void tar.kill(),
    });
    return new Response(body, { headers: { "Content-Type": "application/gzip", "Content-Disposition": attachment(`${name}.tar.gz`) } });
  }
  if (!st.isFile()) throw new HttpError(400, "not a file or a folder");
  return new Response(Bun.file(path), {
    headers: { "Content-Type": "application/octet-stream", "Content-Length": String(st.size), "Content-Disposition": attachment(name) },
  });
}

export const MAX_UPLOAD = 2 * 1024 ** 3;

// Streams an upload to a temp file beside the target, then puts it in place: mode "new" only if
// the name is free (409 otherwise, also if it was taken meanwhile), "replace" over a file of
// that name. Never over a folder. At most MAX_UPLOAD bytes (413).
export async function upload(path: string, body: ReadableStream<Uint8Array> | null, mode: string, length: number): Promise<{ size: number; mtime: number }> {
  if (mode !== "new" && mode !== "replace") throw new HttpError(400, "mode must be new or replace");
  // A replaced file keeps its permissions (a 600 key, a runnable script).
  let keepMode: number | undefined;
  if (lstatExists(path)) {
    const st = statSync(path);
    if (st.isDirectory()) throw new HttpError(409, "a folder has that name");
    if (mode === "new") throw new HttpError(409, "already exists");
    keepMode = st.mode & 0o7777;
  }
  if (length > MAX_UPLOAD) throw new HttpError(413, "over 2 GB");
  try {
    const fs = statfsSync(dirname(path));
    if (length > fs.bavail * fs.bsize) throw new HttpError(507, "not enough free disk space on the server");
  } catch (e) {
    if (e instanceof HttpError) throw e;
  }
  const tmp = join(dirname(path), `.${basename(path)}.blimp-upload-${process.pid}-${Date.now()}`);
  let size = 0;
  try {
    const fh = await open(tmp, "wx", 0o666);
    try {
      if (body)
        for await (const chunk of body) {
          size += chunk.length;
          if (size > MAX_UPLOAD) throw new HttpError(413, "over 2 GB");
          await fh.write(chunk);
        }
      if (keepMode !== undefined) await fh.chmod(keepMode);
    } finally {
      await fh.close();
    }
    if (mode === "new") {
      // A hard link fails if the name was taken meanwhile; rename would replace it.
      try {
        linkSync(tmp, path);
      } catch (e: any) {
        if (e?.code === "EEXIST") throw new HttpError(409, "already exists");
        throw e;
      }
      rmSync(tmp, { force: true });
    } else renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  return { size, mtime: ms(statSync(path).mtimeMs) };
}
