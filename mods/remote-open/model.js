// What remote-open decides, kept apart from Herdr so it can be tested on its own: what a request
// asks for, which port a link needs forwarded, which Herdr window takes a request, what an
// image file is, and which ⌘-clicks in a terminal are remote-open's.

// Label keys on the terminal that asked, one set per request, so two at once don't touch:
//   remote-open.req.<id>        {"v":1,"id","t","arg","cwd"}, put there by herdr-open
//   remote-open.bid.<id>.<mac>  when someone last used Herdr on that Mac (ms)
//   remote-open.ack.<id>        the Mac that takes it
// herdr-open takes its req and the bids off when it's done; the ack goes after STALE_MS.
export const PREFIX = "remote-open.";
export const REQ = "remote-open.req.";
export const ACK = "remote-open.ack.";
export const BID = "remote-open.bid.";
export const reqKey = (id) => `${REQ}${id}`;
export const ackKey = (id) => `${ACK}${id}`;
export const bidKey = (id, app) => `${BID}${id}.${app}`;

// herdr-open waits 3 s for an ack. A Mac acks only this soon after it first saw the request,
// so a slow one can't take it after herdr-open gave up and opened it over there.
export const TAKE_WITHIN = 1800;
// Any remote-open label still there after this was left behind (a killed herdr-open).
export const STALE_MS = 120_000;

// Only these public messages cross into the error UI. Targets can include private
// filenames, sign-in query strings and SSH output, none of which belong in props.
const ISSUES = new Map([
  ["missing", "File unavailable. Check the path and try again."],
  ["file", "Couldn’t open the file. Check the connection and try again."],
  ["web", "Couldn’t open the link. Try opening it again."],
  ["busy", "Local port in use. Stop the conflicting service or choose another port."],
  ["route", "No SSH address. Opened without port forwarding."],
  ["forward", "Forwarding failed. Check the remote connection."],
  ["terminal", "No terminal selected. Focus a terminal and try again."],
]);
export const issueText = (code) => ISSUES.get(code) ?? "Couldn’t open this item. Try again.";
export const issueCode = (target, error) => target.kind === "web" ? "web"
  : error?.code === "ENOENT" || error?.message?.includes("isn't a file") ? "missing" : "file";

// The biggest file copied through `exec … base64` (its output is capped at 8 MiB, and base64
// adds a third plus line breaks); bigger ones go over scp, up to MAX_FILE.
export const INLINE_MAX = 5 * 1024 * 1024;
export const MAX_FILE = 100 * 1024 * 1024;

// How long a sign-in's callback port stays forwarded, in seconds.
export const AUTH_SECONDS = 600;
// A page's forward stops once nothing has used it for IDLE_MINUTES: no connection open through
// it at the watcher's checks, one every CHECK_MS. A tab with a dev server's live reload keeps one
// open while it's there.
export const IDLE_MINUTES = 5;
export const IDLE_MS = IDLE_MINUTES * 60_000;
export const CHECK_MS = 20_000;

export const IMAGE_EXTS = ["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg"];
const IMAGE_RE = new RegExp(`\\.(${IMAGE_EXTS.join("|")})$`, "i");

export const isImage = (path) => IMAGE_RE.test(path ?? "");

// Markdown opens rendered in Herdr's viewer, up to MARKDOWN_MAX; a bigger file in its Mac app.
export const MARKDOWN_EXTS = ["md", "markdown"];
const MARKDOWN_RE = new RegExp(`\\.(${MARKDOWN_EXTS.join("|")})$`, "i");
export const isMarkdown = (path) => MARKDOWN_RE.test(path ?? "");
export const MARKDOWN_MAX = 2 * 1024 * 1024;

// What the gallery and Herdr's own viewers show.
export const isViewable = (path) => isImage(path) || isMarkdown(path);

// Other files that open in their Mac app. Only kinds that can't run anything: no apps, scripts
// or .command files, and no web pages either (their scripts would run from a local file).
export const DOC_EXTS = ["pdf", "txt", "csv", "json", "log"];
const DOC_RE = new RegExp(`\\.(${DOC_EXTS.join("|")})$`, "i");
export const isDocument = (path) => DOC_RE.test(path ?? "");
export const opensHere = (path) => isViewable(path) || isDocument(path);

// These require an explicit choice. Never add them to the types a program
// can ask to open automatically. Office documents are Finder-only.
export const isHtml = (path) => /\.html?$/i.test(path);
export const isOffice = (path) => /\.(pptx|docx|xlsx)$/i.test(path);

// The request the shim puts on its terminal: {"v":1,"id","t","arg","cwd"}.
export function parseRequest(value) {
  if (typeof value !== "string" || value.length > 16384) return null;
  let r;
  try {
    r = JSON.parse(value);
  } catch {
    return null;
  }
  if (!r || typeof r !== "object" || r.v !== 1) return null;
  if (typeof r.id !== "string" || !/^[0-9a-f]{6,32}$/.test(r.id)) return null;
  if (typeof r.arg !== "string" || r.arg === "" || hasControl(r.arg)) return null;
  const cwd = typeof r.cwd === "string" && r.cwd.startsWith("/") && !hasControl(r.cwd) ? r.cwd : null;
  return { id: r.id, t: Number.isFinite(r.t) ? r.t : 0, arg: r.arg, cwd };
}

export const hasControl = (s) => /[\u0000-\u001f\u007f]/.test(s);

// The valid requests on one terminal's labels, each under its own id.
export function requestsIn(labels) {
  const out = [];
  for (const [key, value] of Object.entries(labels ?? {})) {
    if (!key.startsWith(REQ)) continue;
    const req = parseRequest(value);
    if (req && req.id === key.slice(REQ.length)) out.push(req);
  }
  return out;
}

// "studio/t5" → { machine: "studio", id: "t5" }; a bare "t5" is this computer's.
export function splitAddress(address) {
  const i = (address ?? "").lastIndexOf("/");
  return i < 0 ? { machine: null, id: address } : { machine: address.slice(0, i), id: address.slice(i + 1) };
}

// Collapses "." and ".." in an absolute path.
export function normalize(path) {
  const out = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return `/${out.join("/")}`;
}

// What a request's argument is: a web page, or a file on the terminal's machine.
export function classify(arg, cwd) {
  if (/^https?:\/\//i.test(arg)) {
    let url;
    try {
      url = new URL(arg);
    } catch {
      return null;
    }
    return url.hostname ? { kind: "web", url: url.href } : null;
  }
  if (/^file:\/\//i.test(arg)) {
    let url;
    try {
      url = new URL(arg);
    } catch {
      return null;
    }
    if (url.hostname && url.hostname !== "localhost") return null;
    let path;
    try {
      path = decodeURIComponent(url.pathname);
    } catch {
      return null;
    }
    return path.startsWith("/") && !hasControl(path) ? { kind: "file", path: normalize(path) } : null;
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(arg)) return null; // mailto:, vscode:, … stay with the machine's opener
  if (arg.startsWith("/")) return { kind: "file", path: normalize(arg) };
  if (cwd) return { kind: "file", path: normalize(`${cwd}/${arg}`) };
  return null;
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
export const isLoopback = (host) => LOOPBACK.has((host ?? "").toLowerCase());

// Only ports from 1024 up are forwarded: below that are system services, never a dev server
// or a sign-in's callback.
function loopbackPort(text) {
  let url;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (!/^https?:$/.test(url.protocol) || !isLoopback(url.hostname) || !url.port) return null;
  const port = Number(url.port);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return null;
  return { port, host: url.hostname === "[::1]" ? "::1" : url.hostname.toLowerCase() };
}

// Parameters that carry a sign-in's redirect (OAuth's redirect_uri and its cousins), and those
// that carry another sign-in URL one level down (Google's `continue`, `next`).
const name = (k) => k.toLowerCase().replace(/[_-]/g, "");
const REDIRECT = new Set(["redirecturi", "redirecturl", "redirect", "redirectto", "callback", "callbackurl", "returnto", "returnurl"]);
const CARRIES = new Set([...REDIRECT, "continue", "next", "target", "url", "goto", "dest", "destination", "fromuri"]);

function params(url) {
  const out = [...url.searchParams.entries()];
  if (url.hash.length > 1) {
    try {
      out.push(...new URLSearchParams(url.hash.slice(1)).entries());
    } catch {
      // a fragment that isn't a query
    }
  }
  return out;
}

const callbackIn = (url) => {
  for (const [k, v] of params(url)) {
    if (!REDIRECT.has(name(k))) continue;
    const hit = loopbackPort(v);
    if (hit) return hit;
  }
  return null;
};

// The port a page needs forwarded from the machine it came from, if any: the page itself on
// localhost (a dev server), or a sign-in whose redirect goes back to localhost (OAuth, OIDC).
export function loopbackTarget(href) {
  const direct = loopbackPort(href);
  if (direct) return { ...direct, auth: false };
  let url;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  if (!/^https?:$/.test(url.protocol)) return null;
  const hit = callbackIn(url);
  if (hit) return { ...hit, auth: true };
  for (const [k, v] of params(url)) {
    if (!CARRIES.has(name(k)) || !/^https?:\/\//i.test(v)) continue;
    let inner;
    try {
      inner = new URL(v);
    } catch {
      continue;
    }
    const deep = callbackIn(inner);
    if (deep) return { ...deep, auth: true };
  }
  return null;
}

// The bids for request `id`: [{app, at}], `at` being when that Mac was last used.
export function bidsFor(labels, id) {
  const pre = `${BID}${id}.`;
  const out = [];
  for (const [key, value] of Object.entries(labels ?? {})) {
    if (key.startsWith(pre) && key.length > pre.length) out.push({ app: key.slice(pre.length), at: Number(value) || 0 });
  }
  return out;
}

// The Herdr window used most recently takes it; equal times go to the first name.
export function winner(bids) {
  let best = null;
  for (const b of bids) if (!best || b.at > best.at || (b.at === best.at && b.app < best.app)) best = b;
  return best?.app ?? null;
}

export const ackOf = (labels, id) => (typeof labels?.[ackKey(id)] === "string" ? labels[ackKey(id)] : null);

// A label key part for this Mac: its host name, lower case, [a-z0-9-] only, and a random tag
// kept per install, since two Macs can share a host name.
export const appName = (host, tag = "") => `${baseAppName(host)}${tag ? `-${tag}` : ""}`;
const baseAppName = (host) => (host ?? "").trim().toLowerCase().replace(/\..*$/, "").replace(/[^a-z0-9-]/g, "-").slice(0, 40) || "herdr";

// ---------------------------------------------------------------------------
// Files

// "1kx3f9-8d2c1a-shot.png": when it was copied, which file it was, and its own name, cleaned.
export function cacheName(machine, path, now) {
  const base = path.split("/").pop() || "file";
  const clean = base.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "_").slice(-80);
  return `${now.toString(36)}-${hash(`${machine ?? ""}:${path}`)}-${clean}`;
}

export const cacheTime = (name) => parseInt(name.split("-")[0], 36) || 0;

function hash(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
  return h.toString(16).padStart(8, "0");
}

// "shot.png", then "shot (2).png", "shot (3).png", …: the first name `taken` says is free.
export async function freeName(name, taken) {
  if (!(await taken(name))) return name;
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  for (let n = 2; n < 1000; n++) {
    const next = `${stem} (${n})${ext}`;
    if (!(await taken(next))) return next;
  }
  return null;
}

export const parseSize = (wcOut) => {
  const n = parseInt(String(wcOut).trim().split(/\s+/)[0], 10);
  return Number.isFinite(n) ? n : null;
};

const B64 = new Int16Array(128).fill(-1);
"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".split("").forEach((c, i) => (B64[c.charCodeAt(0)] = i));

// Base64 to bytes; line breaks and padding are skipped (GNU base64 wraps at 76 columns).
export function decodeBase64(text) {
  const out = new Uint8Array(Math.floor((text.length * 3) / 4) + 3);
  let n = 0;
  let acc = 0;
  let bits = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    const v = c < 128 ? B64[c] : -1;
    if (v < 0) continue;
    acc = (acc << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[n++] = (acc >> bits) & 0xff;
    }
  }
  return out.subarray(0, n);
}

const u16be = (b, i) => (b[i] << 8) | b[i + 1];
const u16le = (b, i) => b[i] | (b[i + 1] << 8);
const u24le = (b, i) => b[i] | (b[i + 1] << 8) | (b[i + 2] << 16);
const u32be = (b, i) => ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
const i32le = (b, i) => b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24);
const ascii = (b, i, n) => String.fromCharCode(...b.subarray(i, i + n));

// An image's size in pixels from its first bytes, or null when the format isn't known.
export function imageSize(b) {
  if (!b || b.length < 10) return null;
  if (b[0] === 0x89 && ascii(b, 1, 3) === "PNG" && b.length >= 24) return { w: u32be(b, 16), h: u32be(b, 20) };
  if (ascii(b, 0, 4) === "GIF8") return { w: u16le(b, 6), h: u16le(b, 8) };
  if (ascii(b, 0, 2) === "BM" && b.length >= 26) return { w: Math.abs(i32le(b, 18)), h: Math.abs(i32le(b, 22)) };
  if (ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 4) === "WEBP" && b.length >= 30) {
    const chunk = ascii(b, 12, 4);
    if (chunk === "VP8 ") return { w: u16le(b, 26) & 0x3fff, h: u16le(b, 28) & 0x3fff };
    if (chunk === "VP8L") return { w: 1 + (((b[22] & 0x3f) << 8) | b[21]), h: 1 + (((b[24] & 0x0f) << 10) | (b[23] << 2) | ((b[22] & 0xc0) >> 6)) };
    if (chunk === "VP8X") return { w: 1 + u24le(b, 24), h: 1 + u24le(b, 27) };
    return null;
  }
  if (b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) {
        i++;
        continue;
      }
      const m = b[i + 1];
      if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7) || m === 0xff) {
        i += m === 0xff ? 1 : 2;
        continue;
      }
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { w: u16be(b, i + 7), h: u16be(b, i + 5) };
      i += 2 + u16be(b, i + 2);
    }
    return null;
  }
  const head = ascii(b, 0, Math.min(b.length, 2048));
  if (/<svg[\s>]/i.test(head)) return svgSize(head);
  return null;
}

function svgSize(text) {
  const tag = text.match(/<svg[^>]*>/i)?.[0] ?? "";
  const num = (name) => {
    const m = tag.match(new RegExp(`\\s${name}\\s*=\\s*["']\\s*([0-9.]+)\\s*(px)?\\s*["']`, "i"));
    return m ? Number(m[1]) : null;
  };
  const w = num("width");
  const h = num("height");
  if (w && h) return { w: Math.round(w), h: Math.round(h) };
  const vb = tag.match(/viewBox\s*=\s*["']\s*[-0-9.]+[\s,]+[-0-9.]+[\s,]+([0-9.]+)[\s,]+([0-9.]+)/i);
  if (vb) return { w: Math.round(Number(vb[1])), h: Math.round(Number(vb[2])) };
  return { w: 800, h: 600 };
}

// The largest size of w×h that fits in maxW×maxH, never bigger than the image itself.
export function fit(w, h, maxW, maxH) {
  if (!(w > 0) || !(h > 0)) return { w: Math.max(0, Math.floor(maxW)), h: Math.max(0, Math.floor(maxH)) };
  const s = Math.min(1, maxW / w, maxH / h);
  return { w: Math.max(1, Math.floor(w * s)), h: Math.max(1, Math.floor(h * s)) };
}

// The viewer window's size for an image: room for the picture and the title bar, within
// what a laptop screen can show.
export function viewerSize(img, bar) {
  const inner = img ? fit(img.w, img.h, 1100, 760) : { w: 640, h: 420 };
  return { width: Math.max(380, inner.w + 2), height: Math.max(240, inner.h + bar + 2) };
}

// UTF-8 bytes as text, with U+FFFD for what isn't UTF-8 (the runtime has no TextDecoder).
export function decodeUtf8(bytes) {
  let out = "";
  let i = 0;
  const n = bytes.length;
  if (n >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) i = 3; // a BOM
  const cont = (k) => k < n && (bytes[k] & 0xc0) === 0x80;
  while (i < n) {
    const b = bytes[i];
    let cp = 0xfffd;
    let len = 1;
    if (b < 0x80) cp = b;
    else if (b >= 0xc2 && b < 0xe0 && cont(i + 1)) [cp, len] = [((b & 0x1f) << 6) | (bytes[i + 1] & 0x3f), 2];
    else if (b >= 0xe0 && b < 0xf0 && cont(i + 1) && cont(i + 2)) {
      const c = ((b & 0x0f) << 12) | ((bytes[i + 1] & 0x3f) << 6) | (bytes[i + 2] & 0x3f);
      if (c >= 0x800 && (c < 0xd800 || c > 0xdfff)) [cp, len] = [c, 3];
    } else if (b >= 0xf0 && b < 0xf5 && cont(i + 1) && cont(i + 2) && cont(i + 3)) {
      const c = ((b & 0x07) << 18) | ((bytes[i + 1] & 0x3f) << 12) | ((bytes[i + 2] & 0x3f) << 6) | (bytes[i + 3] & 0x3f);
      if (c >= 0x10000 && c <= 0x10ffff) [cp, len] = [c, 4];
    }
    out += String.fromCodePoint(cp);
    i += len;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Printed paths for the right-click menu and gallery.

const EXT = [...IMAGE_EXTS, ...MARKDOWN_EXTS, ...DOC_EXTS, "html?", "pptx", "docx", "xlsx"].join("|");
const QUOTED = new RegExp(`(["'\`])((?:file://)?[^"'\`\\n]*?\\.(?:${EXT}))\\1`, "gi");
// Consume a whole token before checking its suffix. Searching for an extension
// from every position in a long log line or base64 payload is quadratic.
// Keep short filename qualifiers while leaving Write(path) and Markdown links separate.
const PATH_TOKEN = /(?:file:\/\/)?(?:\([\p{L}\p{M}\p{N} _-]{1,64}\)(?=[./_-])|\[[\p{L}\p{M}\p{N} _-]{1,64}\](?=[./_-])|[\p{L}\p{M}\p{N}\p{So}._@%+~/-]|\\[ ()[\]])+/giu;
const FILE_END = new RegExp('\\.(?:' + EXT + ')(?=\\.*$)', 'i');
const unescapePath = path => path.replace(/\\([ ()[\]])/g, "$1");
const terminalLines = text => String(text ?? "").replace(/\x1b\[[0-9;:]*m/g, "").split("\n");
const URL_SPAN = /https?:\/\/[^\s"'\`<>()]+/gi;
const DIR_QUOTED = /(["'\`])((?:file:\/\/)?[^"'\`\n]+?\/)\1/g;
const DIR_HEADER = /^\s*(?:[-*•]\s+)?((?:~\/|\/)[^"'\`<>|\n]+?):\s*$/;

// Joins rows from Herdr's terminalRows() into text, keeping soft-wrapped lines whole.
export function joinTerminalRows(rows) {
  if (!Array.isArray(rows) || !rows.length) return "";
  let out = "";
  for (const row of rows) {
    const cells = row?.cells ?? [];
    let end = cells.length;
    while (end > 0 && !cells[end - 1]?.text) end--;
    let text = "";
    for (let i = 0; i < end; i++) text += cells[i]?.text || " ";
    if (row?.wrapped) out += end < cells.length ? `${text} ` : text;
    else out += `${text}\n`;
  }
  return out;
}

// The path that ends at a bare match and starts at the nearest "/" or "~/" opening a word
// before it, when spaces lie between: null otherwise.
function withSpaces(line, at, bare) {
  for (let s = at - 1; s >= 0 && at - s <= 240; s--) {
    const c = line[s];
    if (`"'\`<>|`.includes(c)) return null;
    const opens = (c === "/" || (c === "~" && line[s + 1] === "/")) && (s === 0 || /[\s(=:]/.test(line[s - 1]));
    if (!opens) continue;
    const path = line.slice(s, at) + bare;
    return /\s/.test(line.slice(s, at)) ? path : null;
  }
  return null;
}

// A path wrapped across the end of the previous line onto the start of this one (e.g.
// "... ~/3D\n  Prints/.../shot.png" or a long path split mid-name).
function wrappedContinuations(lines, i, at, bare) {
  if (i <= 0 || lines[i].slice(0, at).trim() !== "" || bare.startsWith("/") || bare.startsWith("~/") || /^file:\/\//i.test(bare)) return [];
  const prev = lines[i - 1].trimEnd();
  if (!prev) return [];
  for (let s = prev.length - 1; s >= 0 && prev.length - s <= 240; s--) {
    const c = prev[s];
    if (`"'\`<>|`.includes(c)) return [];
    const opens = (c === "/" || (c === "~" && prev[s + 1] === "/")) && (s === 0 || /[\s(=:]/.test(prev[s - 1]));
    if (!opens) continue;
    const head = prev.slice(s);
    if (head.startsWith("//") || isViewable(`x${head}`) || /[.,;!?:)]$/.test(head)) return [];
    if (head.endsWith("/")) return [`${head}${bare}`];
    return [`${head} ${bare}`, `${head}${bare}`];
  }
  return [];
}

function cleanDir(raw) {
  let d = raw;
  if (/^file:\/\//i.test(d)) {
    try {
      d = decodeURIComponent(new URL(d).pathname);
    } catch {
      return null;
    }
  }
  if (!d || d.startsWith("//") || /^[a-z][a-z0-9+.-]*:/i.test(d) || hasControl(d)) return null;
  d = d.replace(/\/+$/, "");
  if (!d || d === "." || d === ".." || d === "~") return null;
  if (d.startsWith("/")) {
    d = normalize(d);
    return d === "/" ? null : d;
  }
  if (d.startsWith("~/")) {
    const rest = normalize(`/${d.slice(2)}`).slice(1);
    return rest ? `~/${rest}` : null;
  }
  return d;
}

// Explicit directory paths printed on a line (trailing "/" or "ls -R"-style "/dir:" headers),
// skipping URLs so "https://host/a/" is never mistaken for a folder.
function lineDirs(line) {
  if (!line.includes("/")) return [];
  const dirs = [];
  const seen = new Set();
  const add = (raw) => {
    const d = cleanDir(raw);
    if (d && !seen.has(d)) {
      seen.add(d);
      dirs.push(d);
    }
  };
  const urls = [...line.matchAll(URL_SPAN)].map((m) => [m.index, m.index + m[0].length]);
  const inUrl = (at) => urls.some(([a, b]) => at >= a && at < b);
  const quoted = [];
  for (const m of line.matchAll(DIR_QUOTED)) {
    if (inUrl(m.index)) continue;
    quoted.push([m.index, m.index + m[0].length]);
    add(m[2]);
  }
  for (const m of line.matchAll(PATH_TOKEN)) {
    if (!m[0].endsWith("/") && !m[0].endsWith("/.")) continue;
    const dir = unescapePath(m[0].replace(/\.$/, ""));
    if (inUrl(m.index) || quoted.some(([a, b]) => m.index >= a && m.index < b)) continue;
    const long = withSpaces(line, m.index, dir);
    if (long) add(long);
    add(dir);
  }
  const hdr = line.match(DIR_HEADER);
  if (hdr) {
    const d = cleanDir(hdr[1]);
    if (d && !/\.[A-Za-z0-9]{1,8}$/.test(baseName(d))) add(d);
  }
  return dirs;
}

const indentOf = (line) => {
  const m = line.match(/^(\s*)/);
  return m ? m[1].length : 0;
};

function joinDir(dir, rel) {
  const cleanRel = rel.replace(/^\.\//, "");
  if (dir.startsWith("/")) return normalize(`${dir}/${cleanRel}`);
  if (dir.startsWith("~/")) {
    const rest = normalize(`/${dir.slice(2)}/${cleanRel}`).slice(1);
    return rest ? `~/${rest}` : rel;
  }
  return `${dir}/${cleanRel}`;
}

function parentDir(dir) {
  if (dir.startsWith("/")) {
    const parts = dir.split("/").filter(Boolean);
    return parts.length >= 2 ? `/${parts.slice(0, -1).join("/")}` : null;
  }
  if (dir.startsWith("~/")) {
    const parts = dir.slice(2).split("/").filter(Boolean);
    return parts.length >= 2 ? `~/${parts.slice(0, -1).join("/")}` : null;
  }
  return null;
}

const DIR_LOOKBACK = 60;
const MAX_CONTEXT_DIRS = 6;

// Recent explicit directories printed above line `i`: ones indented less than line `i` (a parent
// list item or heading) come first, then other recent directories above, closest first.
function contextDirsAbove(lines, dirsByLine, i) {
  const indent = indentOf(lines[i]);
  const parents = [];
  const others = [];
  const seen = new Set();
  const stop = Math.max(0, i - DIR_LOOKBACK);
  for (let k = i - 1; k >= stop && seen.size < MAX_CONTEXT_DIRS; k--) {
    const list = dirsByLine[k];
    if (!list?.length) continue;
    const isParent = indentOf(lines[k]) < indent;
    for (const d of list) {
      if (seen.has(d)) continue;
      seen.add(d);
      (isParent ? parents : others).push(d);
      if (seen.size >= MAX_CONTEXT_DIRS) break;
    }
  }
  return { parents, others };
}

function cleanPrintedFile(raw, menu) {
  let p = raw;
  if (/^file:\/\//i.test(p)) p = classify(p, null)?.path;
  // "//host/x.png" is the end of a web link, not a file.
  if (!p || p.startsWith("//") || hasControl(p)) return null;
  if (!isViewable(p) && !(menu && (isHtml(p) || isOffice(p) || isDocument(p)))) return null;
  if (/^\.[A-Za-z]+$/.test(p)) return null; // a bare ".png" or ".md"
  return p;
}

// The gallery or menu files printed in `text`, most recent first, at most `max`. Relative ones are
// offered both as printed (for the terminal's folder) and joined with explicit directory headers printed
// above them; the machine drops whichever aren't files there.
export function filePaths(text, max = 8, menu = false) {
  const lines = terminalLines(text);
  const dirsByLine = lines.map(lineDirs);
  const seen = new Set();
  const out = [];
  const emit = (p) => {
    if (!p || seen.has(p) || out.length >= max) return;
    seen.add(p);
    out.push(p);
  };
  for (let i = lines.length - 1; i >= 0 && out.length < max; i--) {
    if (!lines[i].includes(".")) continue;
    const found = [];
    const spans = [...lines[i].matchAll(URL_SPAN)].map(m => [m.index, m.index + m[0].length]);
    for (const m of lines[i].matchAll(QUOTED)) {
      if (spans.some(([a, b]) => m.index >= a && m.index < b)) continue;
      found.push({ at: m.index, path: m[2] });
      spans.push([m.index, m.index + m[0].length]);
    }
    // A quoted path's tail ("Shot.png" of "My Shot.png") isn't a path of its own.
    for (const m of lines[i].matchAll(PATH_TOKEN)) {
      if (!FILE_END.test(m[0])) continue;
      const bare = unescapePath(m[0].replace(/\.+$/, ""));
      if (spans.some(([a, b]) => m.index >= a && m.index < b)) continue;
      for (const full of wrappedContinuations(lines, i, m.index, bare)) found.push({ at: m.index + 0.75, path: full });
      // An unquoted path with spaces ("/Users/x/Desktop/Screenshot … at 20.12.45.png") ends in a
      // bare match too: offer the path from where it starts on the line as well, first. The
      // machine keeps whichever is a file.
      const long = withSpaces(lines[i], m.index, bare);
      if (long) found.push({ at: m.index + 0.5, path: long });
      found.push({ at: m.index, path: bare });
    }
    found.sort((a, b) => b.at - a.at);
    for (const f of found) {
      const p = cleanPrintedFile(f.path, menu);
      if (!p) continue;
      if (p.startsWith("/") || p.startsWith("~/")) {
        emit(p);
      } else {
        const { parents, others } = contextDirsAbove(lines, dirsByLine, i);
        const bareName = !p.includes("/");
        for (const d of parents) {
          emit(joinDir(d, p));
          if (bareName) {
            const up = parentDir(d);
            if (up) emit(joinDir(up, p));
          }
        }
        emit(p);
        for (const d of others) {
          emit(joinDir(d, p));
          if (bareName) {
            const up = parentDir(d);
            if (up) emit(joinDir(up, p));
          }
        }
      }
      if (out.length >= max) break;
    }
  }
  return out;
}

// Candidate paths for a clicked relative path `rel`, resolved against explicit directory headers
// printed above it in `text` (and any wrapped-line prefix).
export function contextualCandidates(text, rel) {
  if (typeof rel !== "string" || !rel || rel.startsWith("/") || rel.startsWith("~/") || hasControl(rel)) return [];
  const lines = terminalLines(text);
  const dirsByLine = lines.map(lineDirs);
  const seen = new Set();
  const out = [];
  const emit = (p) => {
    if (p && !seen.has(p)) {
      seen.add(p);
      out.push(p);
    }
  };
  const bareName = !rel.includes("/");
  const findRel = (line) => {
    let at = line.indexOf(rel);
    while (at >= 0) {
      const before = at === 0 ? "" : line[at - 1];
      if (!before || /[\s"'\`(\[{:=,]/.test(before)) return at;
      at = line.indexOf(rel, at + 1);
    }
    return -1;
  };
  let matchedLine = false;
  for (let i = lines.length - 1; i >= 0; i--) {
    const idx = findRel(lines[i]);
    if (idx < 0) continue;
    matchedLine = true;
    for (const full of wrappedContinuations(lines, i, idx, rel)) emit(full);
    const { parents, others } = contextDirsAbove(lines, dirsByLine, i);
    for (const d of [...parents, ...others]) {
      emit(joinDir(d, rel));
      if (bareName) {
        const up = parentDir(d);
        if (up) emit(joinDir(up, rel));
      }
    }
  }
  if (!matchedLine) {
    for (let i = lines.length - 1; i >= 0; i--) {
      for (const d of dirsByLine[i]) {
        emit(joinDir(d, rel));
        if (bareName) {
          const up = parentDir(d);
          if (up) emit(joinDir(up, rel));
        }
      }
    }
  }
  return out;
}

export const baseName = (path) => path.split("/").filter(Boolean).pop() ?? path;

// ---------------------------------------------------------------------------
// ⌘-clicks on links and paths in a terminal (link.js; mod.json's link_handlers say which reach it)

// The end of a clicked path that says where in the file, not what it's called: ":12", ":12:3",
// ":5-12", "#L5", "#L5-L12".
const COORDS = /(?::\d+(?::\d+)?(?:-\d+(?::\d+)?)?|#L\d+(?:-L?\d+)?)$/;

// Only an explicit choice can take these actions. In particular opensHere()
// stays narrower for requests that programs can send without a click.
export function artifactAction(path) {
  if (isHtml(path)) return "preview";
  if (!/(?:^|\/)\.codex-artifacts\//.test(path)) return null;
  if (/\.zip$/i.test(path)) return "download";
  if (/\.command$/i.test(path)) return "source";
  return null;
}

const clickable = (path) => opensHere(path) || Boolean(artifactAction(path));

// A build linked by Codex can live in the project's dist/ or release/ folder.
// Save the archive, never open it. This is only for a choice in the picker.
export const codexAction = (path) => /\.(zip|dmg)$/i.test(path) ? "download" : artifactAction(path);

function fileText(text) {
  if (typeof text !== "string" || !text || text.length > 4096 || hasControl(text)) return null;
  if (/^file:\/\//i.test(text)) text = classify(text, null)?.path;
  if (!text || /^[a-z][a-z0-9+.-]*:/i.test(text)) return null;
  return text;
}

function cleanClickedFile(link) {
  let text = fileText(link.kind === "url" ? link.url : link.path || link.raw);
  if (!text) return null;
  if (!clickable(text)) text = text.replace(COORDS, "");
  return clickable(text) ? text : null;
}

// A Markdown destination from the Codex picker, including a percent-encoded
// ordinary path. A file URI is decoded exactly once by classify().
export function codexPath(raw, cwd, directory = false, local = false) {
  if (typeof raw !== "string" || !raw || raw.startsWith("//")) return null;
  if (!/^file:\/\//i.test(raw)) {
    try {
      raw = decodeURIComponent(raw);
    } catch {
      return null;
    }
  }
  let text = fileText(raw);
  if (!text || text.startsWith("//")) return null;
  if (!directory) text = text.replace(COORDS, "");
  const path = text.startsWith("~/") ? text : classify(text, cwd)?.path;
  if (!path || path === "/") return null;
  if (/\.app\/?$/i.test(path)) return null;
  // Local links of other types may be selected in Finder, never launched.
  return directory || local || opensHere(path) || codexAction(path) || isOffice(path) ? path : null;
}

// What a ⌘-click asks of remote-open, or null for a click that stays Herdr's. Ours are the ones
// in another machine's terminal that this Mac's own opener gets wrong or can't do at all: a page
// on that machine's localhost, a sign-in whose redirect goes back there, and a file remote-open
// opens here. Herdr gives a remote path as it was printed (`raw`): a relative one is resolved
// against the terminal's folder, and "~/…" is left for its machine to expand.
export function linkTarget(click) {
  const link = click?.link;
  const src = click?.source;
  const machine = (typeof src?.machine === "string" && src.machine) || splitAddress(src?.terminal ?? "").machine;
  if (!link || !src || (machine && hasControl(machine))) return null;
  if (!machine && (typeof src.terminal !== "string" || !src.terminal || hasControl(src.terminal))) return null;
  if (link.kind === "url" && !/^file:\/\//i.test(link.url)) {
    if (!machine) return null;
    const page = typeof link.url === "string" && !hasControl(link.url) ? classify(link.url, null) : null;
    return page?.kind === "web" && loopbackTarget(page.url) ? { kind: "web", machine, url: page.url } : null;
  }
  if (link.kind !== "file" && link.kind !== "url") return null;
  const text = cleanClickedFile(link);
  // A local HTML path should open with a browser even when an editor owns
  // the file extension. All other local clicks still belong to Herdr.
  if (!text || (!machine && !isHtml(text))) return null;
  if (text.startsWith("~/")) return { kind: "file", machine, path: text };
  const cwd = typeof src.cwd === "string" && src.cwd.startsWith("/") && !hasControl(src.cwd) ? src.cwd : null;
  const file = classify(text, cwd);
  return file?.kind === "file" && clickable(file.path) ? { kind: "file", machine, path: file.path } : null;
}

// Enriches a ⌘-click target with its source terminal (for the viewer's gallery button) and
// original relative path (so a path listed under a printed directory header resolves even when
// it isn't under cwd, or when cwd is unknown).
export function linkClick(click) {
  const src = click?.source;
  const terminal = typeof src?.terminal === "string" && src.terminal && !hasControl(src.terminal) ? src.terminal : null;
  const cwd = typeof src?.cwd === "string" && src.cwd.startsWith("/") && !hasControl(src.cwd) ? src.cwd : null;
  const base = linkTarget(click);
  if (base) {
    if (base.kind !== "file") return base;
    const text = cleanClickedFile(click.link);
    const isRel = Boolean(text && opensHere(text) && !text.startsWith("/") && !text.startsWith("~/"));
    return { ...base, ...(terminal ? { terminal } : {}), ...(cwd ? { cwd } : {}), ...(isRel ? { raw: text } : {}) };
  }
  const link = click?.link;
  const machine = (typeof src?.machine === "string" && src.machine) || splitAddress(terminal ?? "").machine;
  if (link?.kind !== "file" || !machine || hasControl(machine) || !terminal) return null;
  const text = cleanClickedFile(link);
  if (!text || !opensHere(text) || text.startsWith("/") || text.startsWith("~/")) return null;
  return { kind: "file", machine, path: null, raw: text, terminal };
}

// link.js leaves each click it takes in localStorage under CLICKS, for the watcher to do: Herdr
// shares that store between a mod's link handler and its copies without props, which the watcher
// is. One the watcher hasn't taken after CLICK_WAIT is done by link.js itself.
export const CLICKS = "clicks";
export const CLICK_WAIT = 1000;

// The clicks waiting there: [{id, at, kind, machine, url | path}], without what isn't one.
export function parseClicks(text) {
  let list;
  try {
    list = JSON.parse(text ?? "[]");
  } catch {
    return [];
  }
  if (!Array.isArray(list)) return [];
  const validPath = (p) => typeof p === "string" && /^(~\/|\/)/.test(p) && !hasControl(p) && clickable(p);
  const validRaw = (r) => typeof r === "string" && r.length > 0 && r.length <= 4096 && !/^(~\/|\/)/.test(r) && !hasControl(r) && opensHere(r);
  const validOptStr = (s) => s === undefined || (typeof s === "string" && s.length > 0 && !hasControl(s));
  return list.filter((j) => {
    if (!j || typeof j.id !== "string" || !Number.isFinite(j.at) || typeof j.machine !== "string" || !j.machine || hasControl(j.machine)) return false;
    if (j.kind === "web") return typeof j.url === "string" && classify(j.url, null)?.kind === "web";
    if (j.kind !== "file") return false;
    if (!validOptStr(j.terminal) || (j.cwd !== undefined && j.cwd !== null && !(typeof j.cwd === "string" && j.cwd.startsWith("/") && !hasControl(j.cwd)))) return false;
    if (j.raw !== undefined && !validRaw(j.raw)) return false;
    return validPath(j.path) || (j.path === null && validRaw(j.raw) && typeof j.terminal === "string" && j.terminal.length > 0);
  });
}

// ---------------------------------------------------------------------------
// The gallery: every image and markdown file a terminal printed, as tiles

// The menu offers this many of the newest itself; the gallery shows up to GALLERY_MAX.
export const MENU_FILES = 4;
export const GALLERY_MAX = 500;
// Lines of history the gallery reads above the screen, after showing what's on it.
export const HISTORY_LINES = 10000;
// The longest side of a tile's picture: sips makes it, so the window never decodes full images.
export const THUMB_PX = 480;

// A tile's picture file in the cache, next to the copies.
export const thumbName = (machine, path, now) => `${cacheName(machine, path, now)}.thumb.png`;

// Runs `fn` on every item, at most `lanes` at a time.
export async function each(list, lanes, fn) {
  let next = 0;
  const lane = async () => {
    while (next < list.length) {
      const i = next++;
      await fn(list[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(lanes, list.length) }, lane));
}

// What the gallery's title bar says about what it found.
export function galleryCount(tiles) {
  const images = tiles.filter((t) => t.kind === "image").length;
  const notes = tiles.length - images;
  const parts = [];
  if (images) parts.push(`${images} image${images === 1 ? "" : "s"}`);
  if (notes) parts.push(`${notes} markdown file${notes === 1 ? "" : "s"}`);
  return parts.join(", ");
}

// ---------------------------------------------------------------------------
// Whether a forward is in use

// This Mac's loopback ports from `netstat -an -p tcp`: the ones listening, and the ones with a
// connection open. A forward's ssh listens on its port and holds a connection there for every
// one through it. Its listener missing means netstat couldn't see it, so it says nothing either way.
export function loopbackPorts(netstat) {
  const listening = new Set();
  const open = new Set();
  for (const line of String(netstat ?? "").split("\n")) {
    const cols = line.trim().split(/\s+/);
    if (!cols[0]?.startsWith("tcp")) continue;
    const port = Number(cols[3]?.match(/^(?:127\.0\.0\.1|::1)\.(\d+)$/)?.[1]);
    if (!port) continue;
    if (cols.at(-1) === "LISTEN") listening.add(port);
    else if (cols.at(-1) === "ESTABLISHED") open.add(port);
  }
  return { listening, open };
}

// How long a forward has gone unused, after one more check. Each check adds the time since the
// one before, but at most two checks' worth, so a Mac waking from sleep doesn't find it long
// unused; a connection seen starts it again from nothing.
export function idleAfter(prev, inUse, now) {
  if (inUse) return { ms: 0, at: now, inUse: true };
  const gap = prev ? Math.min(Math.max(0, now - prev.at), 2 * CHECK_MS) : 0;
  return { ms: (prev?.ms ?? 0) + gap, at: now, inUse: false };
}
