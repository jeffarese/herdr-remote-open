// What remote-open does on this computer: ssh forwards, copying files from other machines,
// opening pages and images. Everything here goes through Herdr's `exec`/`hc` or the runtime's
// fs and net, with values passed as separate arguments, never inside a shell string.

import { exec, hc, appHome, home, notify, openOverlay, panes, terminalRows } from "herdr";
import * as fs from "fs/promises";
import net from "net";
import * as m from "./model.js";
import { CODEX_LINKS, CODEX_FOLDER } from "./codex.js";

export const MOD = "remote-open";
export const VIEWER_KEY = "remote-open-viewer";
export const MARKDOWN_KEY = "remote-open-markdown";
export const BAR = 36;

const dataDir = () => `${appHome()}/data/${MOD}`;
const cacheDir = () => `${dataDir()}/cache`;
const sockDir = () => `${dataDir()}/cm`;
const recordsFile = () => `${dataDir()}/forwards.json`;

export const message = (e) => (e && typeof e.message === "string" ? e.message : String(e));

// ---------------------------------------------------------------------------
// Machines

let machines = { at: 0, list: [] };

// The ssh destination Herdr itself uses for a machine (`hc machine ls`), or null for one it
// reaches some other way (`--via`).
export async function sshTarget(machine) {
  if (!machine) return null;
  if (Date.now() - machines.at > 60_000 || !machines.list.some((x) => x.name === machine)) {
    const r = await hc(["machine", "ls", "--json"]).catch(() => null);
    try {
      if (r?.code === 0) machines = { at: Date.now(), list: JSON.parse(r.stdout).machines ?? [] };
    } catch {
      // keep what we had
    }
  }
  const found = machines.list.find((x) => x.name === machine);
  const target = found && !found.via ? found.target : null;
  return typeof target === "string" && target && !target.startsWith("-") && !m.hasControl(target) && !/\s/.test(target) ? target : null;
}

// This Mac's name in labels: its host name and a tag made once per install, since two Macs can
// share a host name.
export async function myName() {
  const r = await exec("/bin/hostname", ["-s"], { timeout: 3000 }).catch(() => null);
  const file = `${dataDir()}/id`;
  let tag = "";
  try {
    tag = (await fs.readFile(file, "utf8")).trim();
  } catch {
    tag = "";
  }
  if (!/^[0-9a-f]{6}$/.test(tag)) {
    tag = Math.floor(Math.random() * 0x1000000).toString(16).padStart(6, "0");
    await fs.mkdir(dataDir(), { recursive: true }).catch(() => {});
    await fs.writeFile(file, `${tag}\n`).catch(() => {});
  }
  return m.appName(r?.stdout, tag);
}

// A terminal's labels as its machine has them now; terminals() can be a moment behind. Null
// when the machine doesn't answer.
export async function labelsNow(address) {
  const r = await hc(["get", address, "--json"]).catch(() => null);
  if (r?.code !== 0) return null;
  try {
    const labels = JSON.parse(r.stdout)?.labels;
    return labels && typeof labels === "object" ? labels : {};
  } catch {
    return null;
  }
}

// Sets ("k=v") or removes ("k=") labels on a terminal. True when hc did it.
export async function setLabels(address, pairs) {
  if (!pairs.length) return true;
  const r = await hc(["label", address, ...pairs]).catch(() => null);
  return r?.code === 0;
}

// How long ago someone last touched this Mac's keyboard, mouse or trackpad, in ms.
export async function idleMs() {
  const r = await exec("/usr/sbin/ioreg", ["-c", "IOHIDSystem", "-r", "-d", "1", "-k", "HIDIdleTime"], { timeout: 3000 }).catch(() => null);
  const ns = Number(r?.stdout?.match(/"HIDIdleTime"\s*=\s*(\d+)/)?.[1]);
  return Number.isFinite(ns) ? Math.floor(ns / 1e6) : 0;
}

// Whether something on this Mac accepts connections on a loopback port.
export async function listening(port) {
  for (const host of ["127.0.0.1", "::1"]) {
    try {
      const s = await net.connect(host, port);
      s.close();
      return true;
    } catch {
      // nothing there
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Forwards: `ssh -L` processes this mod started, each with its own control socket, so it can
// check one and end exactly that one. Shared by every copy of the mod. A record is written
// (`pending`) before its ssh starts, so a copy closing halfway can't leave one nobody lists.
// `stopped`: when each port's forward was last stopped here. `idle`: how long each page's forward
// has gone unused, as of the last check.

const fw = { list: [], load: null, check: null, version: 0, busy: new Map(), stopped: new Map(), idle: new Map() };
const PENDING_MS = 40_000;

export const forwards = () => fw.list.filter((r) => !r.until || r.until > Date.now());
export const forwardsVersion = () => fw.version;

const validRecord = (r) =>
  r && Number.isInteger(r.port) && r.port > 0 && r.port < 65536 && typeof r.machine === "string" && typeof r.target === "string" && typeof r.sock === "string" && typeof r.host === "string";

async function save() {
  fw.version++;
  try {
    await fs.mkdir(dataDir(), { recursive: true });
    await fs.writeFile(recordsFile(), `${JSON.stringify(fw.list, null, 1)}\n`);
  } catch {
    // the list in memory still works
  }
}

async function alive(r) {
  if (r.until && r.until <= Date.now()) return false;
  const res = await exec("/usr/bin/ssh", ["-S", r.sock, "-O", "check", "--", r.target], { timeout: 5000 }).catch(() => null);
  return res?.code === 0;
}

// Ends the ssh behind a socket, whatever state it's in. The host is only there for ssh's syntax.
async function end(sock, target = "herdr") {
  await exec("/usr/bin/ssh", ["-S", sock, "-O", "exit", "--", target], { timeout: 5000 }).catch(() => null);
  await fs.unlink(sock).catch(() => {});
}

// Forwards that outlived a reload or a restart of Herdr are picked up again; dead ones are ended
// and dropped, and so is any socket with no record. Every copy shares one load, but a copy that
// closes mid-load leaves its calls unsettled, so a load not done in 20 s is started again.
// `fresh` reads the records again even after a load that finished: the list of forwards asks
// that when it opens, and so does link.js, whose list may not be the watcher's.
export function loadForwards(fresh = false) {
  if (fw.load && (fw.load.done ? !fresh : Date.now() - fw.load.at < 20_000)) return fw.load.p;
  const run = { at: Date.now(), done: false, p: null };
  run.p = (async () => {
    let text = "";
    let saved = [];
    try {
      text = await fs.readFile(recordsFile(), "utf8");
      saved = JSON.parse(text);
    } catch {
      saved = [];
    }
    const kept = [];
    for (const r of Array.isArray(saved) ? saved : []) {
      if (!validRecord(r)) continue;
      if (r.pending && Date.now() - r.started < PENDING_MS) kept.push(r); // still starting
      else if (await alive(r)) kept.push({ ...r, pending: false });
      else await end(r.sock, r.target);
    }
    const ports = new Set([...kept.map((r) => r.port), ...fw.busy.keys(), ...fw.list.map((r) => r.port)]);
    for (const name of await fs.readdir(sockDir()).catch(() => [])) {
      const port = Number(name.match(/^(\d+)\.sock$/)?.[1]);
      if (port && !ports.has(port)) await end(`${sockDir()}/${name}`);
    }
    // Forwards started while this ran stay; older ones the file no longer has were stopped, and
    // so was one stopped here after it started, though the file read had it.
    const since = fw.list.filter((r) => r.started >= run.at || fw.busy.has(r.port));
    const stopped = (r) => (fw.stopped.get(r.port) ?? 0) > r.started;
    const before = JSON.stringify(fw.list);
    fw.list = [...kept.filter((r) => !stopped(r) && !since.some((x) => x.port === r.port)), ...since];
    // Written only when it changed: the watcher reads it every CHECK_MS.
    if (`${JSON.stringify(fw.list, null, 1)}\n` !== text) await save();
    else if (JSON.stringify(fw.list) !== before) fw.version++;
  })()
    .catch(() => {})
    .finally(() => {
      run.done = true;
    });
  fw.load = run;
  return run.p;
}

// Drops sign-in forwards whose time is up (their ssh ends by itself). True when one went.
export function expire() {
  const now = Date.now();
  const kept = fw.list.filter((r) => !r.until || r.until > now);
  if (kept.length === fw.list.length) return false;
  fw.list = kept;
  save();
  return true;
}

// The watcher's check, every CHECK_MS: the records are read again, so a forward that ended
// (its ssh gone with the network, stopped by another copy of the mod) goes from the chip, and a
// record left `pending` by a copy that closed is settled. Then each page's forward with no
// connection open through it adds to its unused time; one unused for IDLE_MS is stopped. When
// netstat can't tell (it fails, or doesn't show the forward's own listener), nothing is counted. Callers share a check in flight; one not done in a
// minute (its copy closed) is started again. `now` is for the tests.
export function checkForwards(now = Date.now()) {
  if (fw.check && !fw.check.done && Date.now() - fw.check.at < 60_000) return fw.check.p;
  const run = { at: Date.now(), done: false, p: null };
  run.p = (async () => {
    await loadForwards(true);
    for (const port of fw.idle.keys()) if (!fw.list.some((r) => r.port === port)) fw.idle.delete(port);
    const pages = fw.list.filter((r) => !r.until && !r.pending);
    if (!pages.length) return;
    const r = await exec("/usr/sbin/netstat", ["-an", "-p", "tcp"], { timeout: 10_000 }).catch(() => null);
    if (r?.code !== 0) return;
    const { listening, open } = m.loopbackPorts(r.stdout);
    for (const rec of pages) {
      if (!listening.has(rec.port)) continue;
      const old = fw.idle.get(rec.port);
      const prev = old?.started === rec.started ? old : null;
      const next = { ...m.idleAfter(prev, open.has(rec.port), now), started: rec.started, hold: prev?.hold ?? 0 };
      fw.idle.set(rec.port, next);
      if (next.ms >= m.IDLE_MS && next.hold <= now) await stopUnused(rec);
    }
  })()
    .catch(() => {})
    .finally(() => {
      run.done = true;
    });
  fw.check = run;
  return run.p;
}

// Holds the port as an open does, so a link opened this moment either reuses the forward first
// or waits and starts a new one.
async function stopUnused(r) {
  if (fw.busy.has(r.port)) return;
  fw.busy.set(r.port, Date.now());
  try {
    if (fw.list.find((x) => x.port === r.port)?.started !== r.started) return;
    await stopForward(r);
  } finally {
    fw.busy.delete(r.port);
  }
  notify({ title: `Stopped :${r.port} from ${r.machine}`, body: `Nothing used it for ${m.IDLE_MINUTES} minutes. Open the link again to bring it back.`, level: "info", timeout: 8000 });
}

// A page's forward is in use again from now: just opened, or opened again. A sign-in that reuses
// it holds it for the sign-in's time, used or not.
function used(r, auth = false) {
  const now = Date.now();
  const hold = Math.max(fw.idle.get(r.port)?.started === r.started ? fw.idle.get(r.port).hold : 0, auth ? now + m.AUTH_SECONDS * 1000 : 0);
  fw.idle.set(r.port, { ms: 0, at: now, inUse: true, started: r.started, hold });
}

// For the list: whether a page's forward was in use at the last check, and how long it has gone
// unused.
export function usage(r) {
  const u = fw.idle.get(r.port);
  return u && u.started === r.started ? { inUse: u.inUse, idleMs: u.ms } : { inUse: false, idleMs: 0 };
}

export async function stopForward(r) {
  fw.stopped.set(r.port, Date.now());
  await end(r.sock, r.target);
  fw.list = fw.list.filter((x) => x.port !== r.port);
  fw.idle.delete(r.port);
  await save();
}

export async function stopAll() {
  for (const r of [...fw.list]) await stopForward(r);
}

// Port `port` on this Mac, forwarded to `host:port` on `machine`. A sign-in's forward ends by
// itself after AUTH_SECONDS; a page's stays until it's stopped, or unused for IDLE_MS. The local
// port is the remote one, since that is the port the link and the sign-in's redirect name. One at a time per port: a
// second request waits for the first (`sleep` is the copy's cx.sleep).
export async function ensureForward(want, sleep) {
  const { port } = want;
  while (fw.busy.has(port) && Date.now() - fw.busy.get(port) < PENDING_MS) await sleep(250);
  fw.busy.set(port, Date.now());
  try {
    return await forward(want, sleep);
  } finally {
    fw.busy.delete(port);
  }
}

async function forward({ machine, target, port, host, auth }, sleep) {
  let cur = fw.list.find((r) => r.port === port);
  if (cur && !(await alive(cur))) {
    await end(cur.sock, cur.target);
    fw.list = fw.list.filter((r) => r !== cur);
    cur = null;
  }
  if (cur) {
    if (cur.machine !== machine) return { error: `Port ${port} on this Mac already forwards to ${cur.machine}. Stop that forward first.` };
    // A page's forward serves a sign-in on the same port as well; a new sign-in gets a fresh timer.
    if (!cur.until) {
      used(cur, auth);
      return { record: cur, reused: true };
    }
    await stopForward(cur);
    for (let i = 0; i < 6 && (await listening(port)); i++) await sleep(250); // ssh lets go of it
  }
  if (await listening(port)) return { issue: "busy", error: `Port ${port} is already in use on this Mac, so the link would reach that instead.` };

  await fs.mkdir(sockDir(), { recursive: true });
  const sock = `${sockDir()}/${port}.sock`;
  // macOS caps a socket path near 104 bytes, and ssh adds a temporary suffix while it binds.
  if (sock.length > 84) return { error: `The folder for ssh's control socket is too deep: ${sockDir()}` };
  await end(sock, target); // a socket left from before
  const errFile = `${sockDir()}/${port}.err`;
  const remote = host.includes(":") ? `[${host}]` : host;
  const binds = [`127.0.0.1:${port}:${remote}:${port}`, ...(host === "::1" ? [`[::1]:${port}:${remote}:${port}`] : [])];
  const args = [
    "-f", "-T", "-M", "-S", sock,
    "-o", "BatchMode=yes",
    "-o", "ExitOnForwardFailure=yes",
    "-o", "ControlPersist=no",
    "-o", "ConnectTimeout=10",
    "-o", "ServerAliveInterval=30",
    ...binds.flatMap((b) => ["-L", b]),
    ...(auth ? [] : ["-N"]),
    "--", target,
    ...(auth ? ["sleep", String(m.AUTH_SECONDS)] : []),
  ];
  const now = Date.now();
  const record = { port, machine, target, host, sock, started: now, until: auth ? now + m.AUTH_SECONDS * 1000 : null, pending: true };
  fw.list = [...fw.list.filter((x) => x.port !== port), record];
  await save();
  // ssh -f keeps its output open in the background: give it /dev/null and a file, so the
  // command comes back as soon as the forward is up.
  const script = 'e=$1; shift; exec /usr/bin/ssh "$@" </dev/null >/dev/null 2>"$e"';
  const r = await exec("/bin/sh", ["-c", script, "sh", errFile, ...args], { timeout: 30_000 }).catch((e) => ({ code: -1, stderr: message(e) }));
  if (r.code !== 0) {
    fw.list = fw.list.filter((x) => x !== record);
    await save();
    let why = "";
    try {
      why = (await fs.readFile(errFile, "utf8")).trim().split("\n").filter(Boolean).pop() ?? "";
    } catch {
      why = r.stderr?.trim() ?? "";
    }
    return { error: `Couldn't forward port ${port} from ${machine}${why ? `: ${why}` : "."}` };
  }
  const up = { ...record, pending: false };
  fw.list = fw.list.map((x) => (x === record ? up : x));
  if (!auth) used(up);
  await save();
  return { record: up };
}

// ---------------------------------------------------------------------------
// Files

// Prints a file's size when it is a regular file this user can read: never a device or a folder.
const SIZE = '[ -f "$1" ] && [ -r "$1" ] || exit 3; exec wc -c <"$1"';
// From stdin: macOS's base64 takes no file argument (it wants -i), GNU and busybox take either.
const BASE64 = 'exec base64 <"$1"';

// Marks a copy the way a browser marks a download, so macOS treats it as coming from elsewhere.
async function quarantine(local) {
  const flag = `0081;${Math.floor(Date.now() / 1000).toString(16)};Herdr;`;
  await exec("/usr/bin/xattr", ["-w", "com.apple.quarantine", flag, local], { timeout: 5000 }).catch(() => null);
}

// Copies a file into the cache under the app's folder, where Herdr can draw it. Returns its
// path there (absolute, and relative to the app's folder) and its bytes.
export async function fetchFile(machine, path, target) {
  const base = m.baseName(path);
  const where = machine ? { on: machine } : {};
  const st = await exec("/bin/sh", ["-c", SIZE, "sh", path], { ...where, timeout: 15_000 }).catch(() => null);
  const size = st?.code === 0 ? m.parseSize(st.stdout) : null;
  if (size === null) {
    const err = new Error(`${base} isn't a file${machine ? ` on ${machine}` : ""} any more.`);
    err.code = "ENOENT";
    throw err;
  }
  if (size > m.MAX_FILE) throw new Error(`${base} is ${Math.round(size / 1048576)} MB, more than remote-open copies.`);
  await fs.mkdir(cacheDir(), { recursive: true });
  // Keep the original page and launcher inert, even if someone browses the cache.
  const action = m.artifactAction(path);
  const name = m.cacheName(machine, path, Date.now()) + (action === "source" || action === "preview" ? ".txt" : "");
  const local = `${cacheDir()}/${name}`;
  const rel = `data/${MOD}/cache/${name}`;
  const failed = (e) => ({ code: -1, stderr: message(e) });
  let bytes;
  if (machine && size <= m.INLINE_MAX) {
    const r = await exec("/bin/sh", ["-c", BASE64, "sh", path], { on: machine, timeout: 60_000 }).catch(failed);
    if (r.code !== 0) throw new Error(`Couldn't copy ${base} from ${machine}.`);
    bytes = m.decodeBase64(r.stdout);
    if (bytes.length !== size) throw new Error(`${base} changed while it was copied from ${machine}. Try again.`);
    await fs.writeFile(local, bytes);
  } else {
    // Small remote files travel through Herdr. Only scp needs an SSH target.
    if (machine && target === undefined) target = await sshTarget(machine);
    if (machine && !target) throw new Error(`${base} is over ${m.INLINE_MAX / 1048576} MB, and ${machine} has no ssh address to copy it with.`);
    // cp, not fs, for a file here: the runtime's fs only reaches some folders.
    const r = machine
      ? await exec("/usr/bin/scp", ["-q", "-o", "BatchMode=yes", "--", `${target}:${path}`, local], { timeout: 300_000 }).catch(failed)
      : await exec("/bin/cp", ["--", path, local], { timeout: 60_000 }).catch(failed);
    if (r.code !== 0) throw new Error(`Couldn't copy ${base}${machine ? ` from ${machine}` : ""}.`);
    bytes = await fs.readFile(local);
  }
  // What was copied, not what was measured: the file can have grown in between.
  if (bytes.length > m.MAX_FILE) {
    await fs.unlink(local).catch(() => {});
    throw new Error(`${base} is more than remote-open copies.`);
  }
  await quarantine(local);
  return { local, rel, bytes };
}

// Copies older than `days` go.
export async function sweepCache(days = 3) {
  const cutoff = Date.now() - days * 86_400_000;
  const names = await fs.readdir(cacheDir()).catch(() => []);
  for (const name of names) if (m.cacheTime(name) < cutoff) await fs.unlink(`${cacheDir()}/${name}`).catch(() => {});
}

// An image or a markdown file opens in Herdr's floating viewer; a PDF or text file in its Mac
// app. Nothing else is copied here.
// `extra` goes into the image viewer's props: the gallery passes `set` ({paths, at}), the images
// the viewer steps through with the arrow keys.
export async function openFile(machine, path, extra = {}, current = () => true) {
  if (!m.opensHere(path)) throw new Error(`remote-open only opens images, markdown, PDFs and text files, not ${m.baseName(path)}.`);
  if (m.isMarkdown(path)) {
    const got = await fetchFile(machine, path);
    if (!current()) return;
    if (got.bytes.length > m.MARKDOWN_MAX) {
      if (!(await openInApp(got.local))) throw new Error(`macOS couldn't open ${m.baseName(path)}.`);
      return;
    }
    openOverlay({
      mod: MOD,
      kind: "window",
      key: MARKDOWN_KEY,
      width: 760,
      height: 680,
      props: { ...extra, view: "markdown", text: m.decodeUtf8(got.bytes), local: got.local, name: m.baseName(path), machine, path },
    });
    return;
  }
  if (m.isImage(path)) {
    const got = await fetchFile(machine, path);
    if (!current()) return;
    const size = m.imageSize(got.bytes);
    if (size && (size.w > 16384 || size.h > 16384 || size.w * size.h > 64e6)) {
      // Too big to decode in a Herdr window; its Mac app copes.
      if (!(await openInApp(got.local))) throw new Error(`macOS couldn't open ${m.baseName(path)}.`);
      return;
    }
    const { width, height } = m.viewerSize(size, BAR);
    openOverlay({
      mod: MOD,
      kind: "window",
      key: VIEWER_KEY,
      width,
      height,
      props: { ...extra, view: "image", file: got.rel, local: got.local, name: m.baseName(path), machine, path, w: size?.w ?? null, h: size?.h ?? null },
    });
    return;
  }
  const local = machine ? (await fetchFile(machine, path)).local : path;
  const r = await exec("/usr/bin/open", [local]).catch((e) => ({ code: -1, stderr: message(e) }));
  if (r.code !== 0) throw new Error(`macOS couldn't open ${m.baseName(path)}.`);
}

// A page opens in the browser here. One on the other machine's localhost, or a sign-in whose
// redirect goes back there, gets its port forwarded first. `cx` is a copy's, or link.js's
// stand-in with the two calls used here, `open_url` and `sleep`.
export async function openWeb(machine, url, cx) {
  const lb = machine ? m.loopbackTarget(url) : null;
  if (!lb) {
    await cx.open_url(url);
    return;
  }
  const target = await sshTarget(machine);
  if (!target) {
    notify({ title: "Couldn't forward the link", body: `${machine} has no ssh address in Herdr, so port ${lb.port} can't come to this Mac. Opened it anyway.`, level: "error" });
    await cx.open_url(url);
    return "route";
  }
  const r = await ensureForward({ machine, target, port: lb.port, host: lb.host, auth: lb.auth }, (ms) => cx.sleep(ms));
  if (r.error) {
    notify({ title: "Couldn't open the link", body: r.error, level: "error" });
    return r.issue ?? "forward";
  }
  await cx.open_url(url);
  notify(
    lb.auth
      ? { title: "Sign-in opened here", body: `Port ${lb.port} on ${machine} comes to this Mac for ${m.AUTH_SECONDS / 60} minutes, so the sign-in can finish there.`, level: "info", timeout: 6000 }
      : { title: `Opened :${lb.port} from ${machine}`, body: `${r.reused ? "Using the forward that was already up. " : ""}The port stays forwarded while you use it, and stops after ${m.IDLE_MINUTES} minutes unused.`, level: "info", timeout: 5000 },
  );
}

// A file's absolute path on its machine: "~/…" is under that machine's home, which only it knows.
const HOME = 'printf "%s\\n" "$HOME"';
async function expandHome(machine, path) {
  if (!path.startsWith("~/")) return path;
  const r = await exec("/bin/sh", ["-c", HOME, "sh"], machine ? { on: machine, timeout: 10_000 } : { timeout: 10_000 }).catch(() => null);
  const dir = r?.code === 0 ? r.stdout.trim() : "";
  if (!dir.startsWith("/") || m.hasControl(dir)) throw new Error(`Couldn't find your home folder${machine ? ` on ${machine}` : ""}.`);
  return m.normalize(`${dir}/${path.slice(2)}`);
}

// Fullscreen Codex links. Pass only the terminal's local ID to hc on its own
// machine. Never pick a machine, command or local destination from the reply.
export async function codexLinks(address, cwd, term) {
  const { machine, id } = m.splitAddress(address);
  if (!/^t[a-z0-9]+$/i.test(id)) throw new Error("No terminal available.");
  // The shell can have started in a different folder from the Codex process.
  let foreground = term?.foreground;
  if (!foreground?.cwd) {
    try {
      const current = await hc(["get", address, "--json"]);
      if (current.code === 0) foreground = JSON.parse(current.stdout).foreground ?? foreground;
    } catch {
      // Fall back to the pane's folder if the foreground process is unavailable.
    }
  }
  cwd = foreground?.cwd ?? cwd;
  if (!cwd?.startsWith("/") || m.hasControl(cwd)) throw new Error("No terminal folder available.");
  const argv = foreground?.argv ?? term?.argv;
  const resume = Array.isArray(argv) && argv.includes("resume") && argv.find((s) => /^[\da-f-]{36}$/i.test(s));
  const r = await exec("/usr/bin/env", ["python3", "-I", "-c", CODEX_LINKS, id, cwd, resume || ""], { on: machine, timeout: 8000 }).catch(() => null);
  if (r?.code !== 0) throw new Error(`Couldn't read Codex links on ${machine ?? "this Mac"}. Check Python 3, hc and Codex history.`);
  const links = JSON.parse(r.stdout);
  if (links === null) throw new Error("Several replies match. Scroll to show more of the reply.");
  const out = [];
  for (const [label, raw, directory = false] of links) {
    const path = m.codexPath(raw, cwd, directory === true, !machine);
    if (path && typeof label === "string" && label && !m.hasControl(label)) out.push({ label, path, directory: directory === true });
  }
  if (links.length && !out.length) throw new Error("Found Codex links, but none of these file types are supported.");
  return out;
}

// Standalone HTML gets an opaque origin. Stream the page into a fixed frame as
// base64 so its contents can never change the wrapper or read adjacent files.
const FRAME = `set -e
{
  printf '%s' '<!doctype html><meta charset="utf-8"><title>Codex preview</title><style>body{margin:0}iframe{display:block;width:100%;height:100vh;border:0}</style><iframe sandbox="allow-scripts" src="data:text/html;charset=utf-8;base64,'
  /usr/bin/base64 < "$1"
  printf '%s' '"></iframe>'
} > "$2"`;

// Use the HTTPS handler, not the .html file association (often a code editor).
// Launch Services only looks up the app. No URL is fetched.
const BROWSER = `ObjC.import("AppKit")
$.NSWorkspace.sharedWorkspace.URLForApplicationToOpenURL($.NSURL.URLWithString("https://example.com/")).path.js`;

async function openInBrowser(path) {
  const found = await exec("/usr/bin/osascript", ["-l", "JavaScript", "-e", BROWSER], { timeout: 5000 }).catch(() => null);
  const app = found?.code === 0 ? found.stdout?.trim() ?? "" : "";
  const open = (flag, name) => exec("/usr/bin/open", [flag, name, path], { timeout: 10_000 }).catch(() => null);
  if (app.startsWith("/") && app.endsWith(".app") && !m.hasControl(app)) {
    if ((await open("-a", app))?.code === 0) return;
  }
  const r = await open("-b", "com.apple.Safari");
  if (r?.code !== 0) throw new Error(`Couldn't open ${m.baseName(path)} in a browser.`);
}

// Keep a local page in its original folder so relative images, CSS and JS
// resolve. Only the selected HTML crosses machines, inside a sandboxed page.
async function browserPage(machine, path) {
  if (!machine) return path;
  const { local } = await fetchFile(machine, path);
  const preview = local.replace(/\.txt$/, "");
  try {
    const r = await exec("/bin/sh", ["-c", FRAME, "sh", local, preview], { timeout: 30_000 });
    if (r.code !== 0) throw new Error(`Couldn't prepare a preview of ${m.baseName(path)}.`);
    await quarantine(preview);
    return preview;
  } finally {
    await fs.unlink(local).catch(() => {});
  }
}

async function openArtifact(machine, path, action) {
  if (action === "preview") return openInBrowser(await browserPage(machine, path));
  const name = m.baseName(path);
  const { local } = await fetchFile(machine, path);
  if (action === "download") {
    const saved = await saveToDownloads(local, name);
    notify({ title: "Saved to Downloads", body: saved, level: "success" });
    return;
  }
  if (action === "source") {
    // TextEdit sees a .txt copy. Never ask Launch Services to open a .command.
    const r = await exec("/usr/bin/open", ["-e", local]);
    if (r.code !== 0) throw new Error(`Couldn't show the source of ${name}.`);
    return;
  }
}

// Only a user action can reach Finder. A viewer has both the source path and
// a full-size cache file. A gallery thumbnail is never a full-size copy.
export async function revealInFinder({ machine, path, local, directory }, current = () => true) {
  if (typeof path !== "string" || !/^(?:~\/|\/)/.test(path) || m.hasControl(path)) throw new Error("No file to show in Finder.");
  path = await expandHome(machine, path);
  let target = path;
  if (machine) {
    if (directory || !(m.opensHere(path) || m.codexAction(path) || m.isOffice(path))) throw new Error("No local copy available.");
    if (local) target = local;
    else if (m.isHtml(path)) target = await browserPage(machine, path);
    else target = (await fetchFile(machine, path)).local;
  }
  if (!current()) return;
  if (typeof target !== "string" || !target.startsWith("/") || m.hasControl(target)) throw new Error("Invalid Finder path.");
  const args = directory ? ["-b", "com.apple.finder", target] : ["-R", target];
  const r = await exec("/usr/bin/open", args, { timeout: 10_000 }).catch(() => null);
  if (r?.code !== 0) throw new Error(`Couldn't show ${m.baseName(path)} in Finder.`);
}

// What the menu or a ⌘-click asked for (model.linkTarget / model.linkClick): a page, or a file on its machine.
export async function openTarget(t, cx) {
  if (t.kind === "web") return openWeb(t.machine, t.url, cx);
  const extra = t.terminal ? { terminal: t.terminal, cwd: t.cwd ?? null } : {};
  const sleep = cx?.sleep ? (ms) => cx.sleep(ms) : null;
  if (t.path) {
    try {
      const path = await expandHome(t.machine, t.path);
      const action = t.codex ? m.codexAction(path) : m.artifactAction(path);
      if (action) return await openArtifact(t.machine, path, action);
      return await openFile(t.machine, path, extra);
    } catch (e) {
      if (e?.code !== "ENOENT" || !t.raw || !t.terminal) throw e;
      const resolved = await resolveInTerminal(t.terminal, t.cwd ?? null, t.raw, sleep);
      if (!resolved) throw e;
      return openFile(t.machine, resolved, extra);
    }
  }
  if (t.raw && t.terminal) {
    const resolved = await resolveInTerminal(t.terminal, t.cwd ?? null, t.raw, sleep);
    if (resolved) return openFile(t.machine, resolved, extra);
  }
  throw new Error(`${targetName(t)} isn't a file${t.machine ? ` on ${t.machine}` : ""} any more.`);
}

export const targetName = (t) => (t.kind === "web" ? "the link" : m.baseName(t.path || t.raw || ""));

// ---------------------------------------------------------------------------
// ⌘-clicks waiting for the watcher (model.CLICKS says why they wait in localStorage). Without a
// localStorage there is nowhere to wait, and link.js does every click itself.

const store = () => {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
};
const waiting = (st) => m.parseClicks(st.getItem(m.CLICKS));
const keep = (st, list) => (list.length ? st.setItem(m.CLICKS, JSON.stringify(list)) : st.removeItem(m.CLICKS));
let clicks = 0;

// Leaves a click for the watcher. Returns its id, or null when it couldn't be left.
export function queueClick(target) {
  const st = store();
  if (!st) return null;
  const now = Date.now();
  const id = `${now.toString(36)}-${(clicks++).toString(36)}-${Math.floor(Math.random() * 0x1000000).toString(36)}`;
  try {
    // Ones nobody took in a minute were left by a handler that ended early.
    keep(st, [...waiting(st).filter((j) => now - j.at < 60_000), { ...target, id, at: now }]);
    return waiting(st).some((j) => j.id === id) ? id : null;
  } catch {
    return null;
  }
}

// Whether the watcher has yet to take a click.
export function clickWaiting(id) {
  const st = store();
  return Boolean(st) && waiting(st).some((j) => j.id === id);
}

// Takes a click back. True when it was still there, so it's link.js's to do.
export function dropClick(id) {
  const st = store();
  if (!st) return true;
  const list = waiting(st);
  if (!list.some((j) => j.id === id)) return false;
  keep(st, list.filter((j) => j.id !== id));
  return true;
}

// Every waiting click, for the watcher: taken off as it reads them.
export function takeClicks() {
  const st = store();
  if (!st) return [];
  try {
    // Removing even an absent key can rewrite the host's whole storage file.
    if (st.length === 0) return [];
    const raw = st.getItem(m.CLICKS);
    if (!raw) return [];
    const list = m.parseClicks(raw);
    st.removeItem(m.CLICKS);
    return list;
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// The viewer's buttons

const COPY_IMAGE = `ObjC.import("AppKit");
function run(argv) {
  const img = $.NSImage.alloc.initWithContentsOfFile(argv[0]);
  if (!img || img.isNil()) return "no";
  const pb = $.NSPasteboard.generalPasteboard;
  pb.clearContents;
  return pb.writeObjects($([img])) ? "ok" : "no";
}`;

export async function copyImage(local) {
  const r = await exec("/usr/bin/osascript", ["-l", "JavaScript", "-e", COPY_IMAGE, local], { timeout: 10_000 }).catch(() => null);
  return r?.code === 0 && r.stdout.trim() === "ok";
}

// Into ~/Downloads under the file's own name, or "name (2).png" when that's taken. Never replaces a file.
// Through test and cp, since the runtime's fs doesn't reach ~/Downloads.
export async function saveToDownloads(local, name) {
  const dir = `${home()}/Downloads`;
  const taken = async (n) => (await exec("/bin/test", ["-e", `${dir}/${n}`]).catch(() => ({ code: 0 }))).code === 0;
  const free = await m.freeName(name.replace(/[/\u0000-\u001f]/g, "_"), taken);
  if (!free) throw new Error("No free name in Downloads.");
  const r = await exec("/bin/cp", ["-n", "--", local, `${dir}/${free}`]).catch((e) => ({ code: -1, stderr: message(e) }));
  if (r.code !== 0) throw new Error("Couldn't save it to Downloads.");
  return free;
}

export async function openInApp(local) {
  const r = await exec("/usr/bin/open", [local]).catch(() => null);
  return r?.code === 0;
}

// ---------------------------------------------------------------------------
// Image and markdown paths on a terminal's screen, for its right-click menu: the newest that are files on
// its machine, at most `max`. Only the screen: the terminal right-clicked is the one shown, and
// for a shown terminal `hc read --lines N` takes 1 to 4 s to add its history (and often gives
// up and returns the screen alone), where the screen comes back in about 10 ms.

const EXISTING = 'cwd=$1; shift; for f do case $f in "~/"*) f=$HOME/${f#"~/"} ;; /*) ;; *) f=$cwd/$f ;; esac; [ -f "$f" ] && printf "%s\\n" "$f"; done; exit 0';
const EXISTING_BATCH = 200;
const READ_SCREEN_MS = 4_000;
const READ_HISTORY_MS = 8_000;

async function raceTimeout(promise, ms, sleep) {
  if (!sleep) return promise;
  let done = false;
  const p = promise.finally(() => {
    done = true;
  });
  const deadline = (async () => {
    const until = Date.now() + ms;
    while (!done) {
      const left = until - Date.now();
      if (left <= 0) return null;
      const t0 = Date.now();
      try {
        await sleep(left);
      } catch {
        return null;
      }
      // Stub sleeps in tests resolve immediately without advancing time: don't cut off hc early.
      if (Date.now() - t0 < 5 && left > 50) return p;
    }
    return p;
  })();
  return Promise.race([p, deadline]);
}

// Reads rows straight from an attached terminal view when Herdr exposes them: instant, complete
// scrollback without `hc read` timing out, and with soft-wrapped lines kept intact.
async function readAttachedRows(address, lines, sleep, scan) {
  if (typeof terminalRows !== "function") return null;
  try {
    const head = terminalRows(address, 0, 1);
    if (!head || !Number.isFinite(head.total) || head.total <= 0) return null;
    const total = head.total;
    const pane = panes().find((p) => p.terminal === address);
    const screenLen = pane?.scroll?.len > 0 ? pane.scroll.len : 120;
    let start;
    let end;
    if (lines > 0) {
      const want = Math.min(total, lines);
      start = Math.max(0, total - want);
      end = total;
    } else if (pane?.scroll?.len > 0 && Number.isFinite(pane.scroll.offset) && pane.scroll.from_bottom > 0) {
      start = Math.max(0, pane.scroll.offset - 30);
      end = Math.min(total, pane.scroll.offset + pane.scroll.len);
    } else {
      const want = Math.min(total, screenLen);
      start = Math.max(0, total - want);
      end = total;
    }
    // Read from the newest end so a disappearing view still gives us recent files.
    // Keep only text between chunks: 10,000 rows of cell objects can fill the JS heap.
    const chunks = [];
    let cursor = end;
    while (cursor > start) {
      if (scan?.cancelled?.()) return null;
      const from = Math.max(start, cursor - 128);
      const chunk = terminalRows(address, from, cursor - from);
      if (!chunk?.rows?.length) break;
      chunks.push(m.joinTerminalRows(chunk.rows));
      if (chunk.rows.length < cursor - from) break;
      cursor = from;
      if (sleep && cursor > start && chunks.length % 4 === 0) await sleep(1);
    }
    if (!chunks.length) return null;
    return { text: chunks.reverse().join(""), total, screenLen, incomplete: cursor > start };
  } catch {
    return null;
  }
}

async function readHc(address, lines, sleep) {
  const p = hc(["read", address, "--lines", String(lines)]).catch(() => null);
  const r = await raceTimeout(p, lines > 0 ? READ_HISTORY_MS : READ_SCREEN_MS, sleep);
  return r && r.code === 0 ? r.stdout : null;
}

async function readTerminal(address, lines = 0, sleep = null, scan = null) {
  const attached = await readAttachedRows(address, lines, sleep, scan);
  if (scan?.cancelled?.()) return null;
  if (attached && !attached.incomplete && !(lines > 0 && attached.total <= attached.screenLen)) return attached.text;
  const older = await readHc(address, lines, sleep);
  if (older === null) scan?.problem?.(lines ? "History unavailable" : "Screen unavailable");
  if (!attached) return older;
  return older ? `${older}\n${attached.text}` : attached.text;
}

async function existingFiles(machine, cwd, candidates, max, sleep = null, scan = null) {
  const clean = candidates.filter((p) => typeof p === "string" && p.length > 0 && p.length <= 4096 && !m.hasControl(p));
  const out = [];
  const seen = new Set();
  // Bound the entire scan, not just each batch. A disconnected peer may never
  // settle an exec. A long list of long paths can also exceed the OS argv limit.
  const deadline = Date.now() + 10_000;
  for (let i = 0; i < clean.length && out.length < max;) {
    if (scan?.cancelled?.()) break;
    const batch = [];
    let length = 0;
    while (i < clean.length && batch.length < EXISTING_BATCH && length < 32_000) {
      length += clean[i].length + 1;
      batch.push(clean[i++]);
    }
    const timeout = deadline - Date.now();
    const e = timeout <= 0 ? null : await raceTimeout(
      exec("/bin/sh", ["-c", EXISTING, "sh", cwd || "/", ...batch], machine ? { on: machine, timeout } : { timeout }).catch(() => null),
      timeout, sleep,
    );
    if (!e || e.code !== 0) {
      scan?.problem?.("File check incomplete");
      break;
    }
    for (const line of e.stdout.split("\n")) {
      if (!line.startsWith("/")) continue;
      const p = m.normalize(line);
      if (seen.has(p)) continue;
      seen.add(p);
      out.push(p);
      if (out.length >= max) break;
    }
    if (i < clean.length && out.length && out.length < max) scan?.progress?.(out);
  }
  return out;
}

// Resolves a clicked relative path against explicit directory headers printed in its terminal.
export async function resolveInTerminal(address, cwd, raw, sleep = null) {
  if (!address) return null;
  const { machine } = m.splitAddress(address);
  for (const lines of [0, 500]) {
    const text = await readTerminal(address, lines, sleep);
    if (!text) continue;
    const candidates = m.contextualCandidates(text, raw);
    if (!candidates.length) continue;
    const found = await existingFiles(machine, cwd, candidates, 1, sleep);
    if (found.length) return found[0];
  }
  return null;
}

// The gallery reads `lines` of history as well, once it has shown what's on the screen.
export async function terminalFiles(address, cwd, max = 5, lines = 0, sleep = null, scan = null) {
  if (!address) return [];
  const { machine } = m.splitAddress(address);
  const text = await readTerminal(address, lines, sleep, scan);
  if (!text || scan?.cancelled?.()) return [];
  // Directory-relative names can produce several guesses per match. A deleted
  // batch of screenshots should not crowd older, existing files out of history.
  const budget = lines > 0 && max === m.GALLERY_MAX ? m.HISTORY_LINES : Math.max(64, max * 6);
  const found = m.filePaths(text, budget + 1, scan?.menu);
  if (!found.length) return [];
  const truncated = found.length > budget;
  if (truncated) found.pop();
  const files = await existingFiles(machine, cwd, found, max, sleep, scan);
  if (truncated && files.length < max) scan?.problem?.("Candidate limit reached · some older files may be missing");
  return files;
}

// ---------------------------------------------------------------------------
// The gallery

export const GALLERY_KEY = "remote-open-gallery";

// A window of tiles for every image and markdown file the terminal printed (main.js fills it).
export function openGallery(address, cwd, directory) {
  openOverlay({ mod: MOD, kind: "window", key: GALLERY_KEY, width: 884, height: 620, props: { view: "gallery", terminal: address, cwd: cwd ?? null, ...(directory ? { directory } : {}) } });
}

export async function directoryFiles(address, directory, scan) {
  const { machine } = m.splitAddress(address);
  const args = ["python3", "-I", "-c", CODEX_FOLDER, directory, String(m.GALLERY_MAX), ...m.IMAGE_EXTS, ...m.MARKDOWN_EXTS];
  const r = await exec("/usr/bin/env", args, { on: machine, timeout: 8000 });
  if (r.code !== 0) throw new Error("Folder unavailable");
  const names = JSON.parse(r.stdout);
  if (names.length > m.GALLERY_MAX) scan.problem("Folder has more files than the gallery can display");
  return names.slice(0, m.GALLERY_MAX)
    .filter(name => typeof name === "string" && !name.startsWith(".") && !name.includes("/") && !m.hasControl(name) && m.isViewable(name))
    .map(name => `${directory}/${name}`);
}

// A tile's picture: a PNG no bigger than THUMB_PX a side, made by sips into the cache, so the
// window never decodes twenty full-size screenshots. An SVG is drawn as it is. From another
// machine the image is copied over first, and that full copy goes again once the tile is made.
// Returns the picture's path relative to the app's folder and its size.
export async function thumbnail(machine, path) {
  const base = m.baseName(path);
  const full = machine ? await fetchFile(machine, path) : null;
  const svg = /\.svg$/i.test(path);
  if (full && svg) return { rel: full.rel, size: m.imageSize(full.bytes) };
  try {
    await fs.mkdir(cacheDir(), { recursive: true });
    const name = svg ? m.cacheName(machine, path, Date.now()) : m.thumbName(machine, path, Date.now());
    const local = `${cacheDir()}/${name}`;
    // The paths are absolute (terminalFiles keeps only those), so none reads as an option.
    const r = svg
      ? await exec("/bin/cp", ["--", path, local], { timeout: 30_000 }).catch((e) => ({ code: -1, stderr: message(e) }))
      : await exec("/usr/bin/sips", ["-Z", String(m.THUMB_PX), "-s", "format", "png", full?.local ?? path, "--out", local], { timeout: 30_000 }).catch((e) => ({ code: -1, stderr: message(e) }));
    if (r.code !== 0) throw new Error(`Couldn't make a preview of ${base}.`);
    if (full) await quarantine(local);
    return { rel: `data/${MOD}/cache/${name}`, size: m.imageSize(await fs.readFile(local)) };
  } finally {
    if (full) await fs.unlink(full.local).catch(() => {});
  }
}
