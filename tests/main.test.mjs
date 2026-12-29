// The copies main.js makes, driven through the stubbed host: the watcher answering requests,
// the menu, the viewer and the forwards list.
import test from "node:test";
import assert from "node:assert/strict";
import { world } from "herdr";
import { text, byId } from "gpui-kit";
import { disk } from "./stubs/fs.mjs";
import { listeners } from "./stubs/net.mjs";
import RemoteOpen, { _state } from "../mods/remote-open/main.js";
import * as m from "../mods/remote-open/model.js";
import * as hostjs from "../mods/remote-open/host.js";
import { handleLink } from "../mods/remote-open/link.js";

// The start of a PNG of w×h: enough for model.imageSize.
function png(w, h) {
  const bytes = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes);
  bytes.writeUInt32BE(w, 16);
  bytes.writeUInt32BE(h, 20);
  return bytes;
}

// A cx whose spawned tasks the test can wait for, with sleeps that pass at once.
function makeCx() {
  const tasks = [];
  const timers = [];
  const cx = {
    opened: [],
    notified: 0,
    spawn(fn) {
      const p = Promise.resolve().then(() => fn(cx));
      tasks.push(p);
      return p;
    },
    sleep: async () => {},
    notify() {
      cx.notified++;
    },
    open_url(url) {
      cx.opened.push(url);
    },
    clipboard: null,
    write_to_clipboard(t) {
      cx.clipboard = t;
    },
    focus_handle: () => ({ focus() {} }),
    stop_propagation() {},
    timer: {
      every: (ms, fn) => timers.push(fn),
      after: (ms, fn) => {
        const handle = setTimeout(() => fn(cx), ms);
        return { cancel: () => clearTimeout(handle) };
      },
    },
    // A copy waiting for its next key command never settles: each round waits for the rest.
    async settle() {
      for (let i = 0; i < 20; i++) await Promise.race([Promise.allSettled(tasks.splice(0)), new Promise((r) => setTimeout(r, 20))]);
    },
    async tick() {
      for (const fn of timers) fn(cx);
      await cx.settle();
    },
  };
  return cx;
}

const labelsOf = (address) => world.terminals.find((t) => t.address === address).labels;

// hc and exec as Herdr would answer them, with labels kept on world.terminals.
function host({ idle = 0, machines = [{ name: "studio", target: "studio-sandbox", via: false, state: "connected" }], wc = "", b64 = "" } = {}) {
  world.hcs = [];
  world.execs = [];
  world.notes = [];
  world.overlays = [];
  world.closed = [];
  world.present = null;
  world.history = null;
  world.hc = async (args) => {
    if (args[0] === "label") {
      const labels = labelsOf(args[1]);
      for (const kv of args.slice(2)) {
        const i = kv.indexOf("=");
        if (kv.slice(i + 1)) labels[kv.slice(0, i)] = kv.slice(i + 1);
        else delete labels[kv.slice(0, i)];
      }
      return { code: 0, stdout: "", stderr: "" };
    }
    if (args[0] === "get") return { code: 0, stdout: JSON.stringify({ address: args[1], labels: labelsOf(args[1]) }), stderr: "" };
    if (args[0] === "machine") return { code: 0, stdout: JSON.stringify({ machines }), stderr: "" };
    if (args[0] === "read") return { code: 0, stdout: (args[3] !== "0" ? world.history : null) ?? world.screen ?? "", stderr: "" };
    return { code: 1, stdout: "", stderr: "?" };
  };
  world.exec = async (cmd, args) => {
    if (cmd === "/bin/hostname") return { code: 0, stdout: "mac-a.local\n", stderr: "" };
    if (cmd === "/usr/sbin/ioreg") return { code: 0, stdout: `"HIDIdleTime" = ${idle * 1e6}\n`, stderr: "" };
    if (cmd === "/bin/sh" && args[0] === "-c" && args[1].includes("/usr/bin/ssh")) return { code: 0, stdout: "", stderr: "" };
    if (cmd === "/bin/sh" && args[0] === "-c" && args[1].includes("for f do")) {
      // With world.present, the files there: the ones asked about, in the order asked.
      if (!world.present) return { code: 0, stdout: world.existing ?? "", stderr: "" };
      const [, , , cwd, ...asked] = args;
      const out = asked.map((f) => (f.startsWith("/") ? f : `${cwd}/${f}`)).filter((f) => world.present.has(f));
      return { code: 0, stdout: out.map((f) => `${f}\n`).join(""), stderr: "" };
    }
    // A tile's picture: a 480×300 PNG where sips was told to put it.
    if (cmd === "/usr/bin/sips") {
      disk.set(args.at(-1), png(480, 300));
      return { code: 0, stdout: "", stderr: "" };
    }
    if (cmd === "/usr/bin/ssh") return { code: 0, stdout: "", stderr: "" };
    if (cmd === "/bin/sh" && args[1].includes("wc -c")) return { code: 0, stdout: wc, stderr: "" };
    if (cmd === "/bin/sh" && args[1].includes("base64")) return { code: 0, stdout: b64, stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
}

const request = (id, arg, cwd = "/home/sandbox") => JSON.stringify({ v: 1, id, t: Date.now(), arg, cwd });
// What herdr-open does: one request label, under its id.
const ask = (address, id, arg) => (labelsOf(address)[m.reqKey(id)] = request(id, arg));
// The acks this Mac wrote, as hc saw them.
const acksBy = (address, id) => world.hcs.filter((a) => a[0] === "label" && a[1] === address && a[2] === `${m.ackKey(id)}=${_state.me}`).length;

// Each test's watcher starts as the only one, as after a reload.
async function watcher() {
  Object.assign(_state, { owner: null, beat: 0, inbox: [], lastUse: 0, wasActive: false, keys: new Map() });
  world.props = {};
  const cx = makeCx();
  const w = new RemoteOpen();
  w.init({}, cx);
  await cx.settle();
  return { w, cx };
}

test("a request there before the watcher started is left alone, however long it stays", async () => {
  host();
  world.window = { platform: "macos", active: true };
  world.terminals = [{ address: "studio/t5", labels: {} }];
  ask("studio/t5", "aaaa00000001", "https://example.com/");
  const { cx } = await watcher();
  await cx.tick();
  // Ten minutes on, the label (a killed herdr-open's) is still there: still not answered.
  _state.seen.set("aaaa00000001", { first: Date.now() - 700_000, last: Date.now() - 700_000 });
  await cx.tick();
  assert.deepEqual(cx.opened, []);
  assert.equal(labelsOf("studio/t5")[m.ackKey("aaaa00000001")], undefined);
});

test("the window in use takes a page and opens it here", async () => {
  host({ idle: 1000 });
  world.window = { platform: "macos", active: true };
  world.terminals = [{ address: "studio/t5", labels: {} }];
  const { cx } = await watcher();
  assert.match(_state.me, /^mac-a-[0-9a-f]{6}$/, "host name and a tag kept per install");
  ask("studio/t5", "aaaa00000002", "https://example.com/docs");
  await cx.tick();
  assert.equal(acksBy("studio/t5", "aaaa00000002"), 1);
  assert.deepEqual(cx.opened, ["https://example.com/docs"]);
  assert.equal(Object.keys(labelsOf("studio/t5")).some((k) => k.startsWith(m.BID)), false, "its bid is taken off again");
});

test("two requests at once on one terminal are both answered", async () => {
  host({ idle: 0 });
  world.window = { platform: "macos", active: true };
  world.terminals = [{ address: "studio/t13", labels: {} }];
  const { cx } = await watcher();
  ask("studio/t13", "aaaa00000010", "https://example.com/a");
  ask("studio/t13", "aaaa00000011", "https://example.com/b");
  await cx.tick();
  assert.deepEqual(cx.opened.sort(), ["https://example.com/a", "https://example.com/b"]);
});

test("a sign-in forwards its callback port for ten minutes, then opens", async () => {
  host({ idle: 0 });
  world.window = { platform: "macos", active: true };
  world.terminals = [{ address: "studio/t6", labels: {} }];
  const { cx } = await watcher();
  const url = "https://accounts.example/auth?redirect_uri=http%3A%2F%2Flocalhost%3A8085%2F";
  ask("studio/t6", "aaaa00000003", url);
  await cx.tick();
  const ssh = world.execs.find(([cmd, args]) => cmd === "/bin/sh" && args[1].includes("/usr/bin/ssh"));
  assert.ok(ssh, "ssh ran");
  const argv = ssh[1].slice(4);
  assert.deepEqual(argv.slice(argv.indexOf("-L"), argv.indexOf("-L") + 2), ["-L", "127.0.0.1:8085:localhost:8085"]);
  assert.deepEqual(argv.slice(argv.indexOf("--")), ["--", "studio-sandbox", "sleep", "600"]);
  assert.equal(argv.includes("-N"), false);
  assert.deepEqual(cx.opened, [url]);
  assert.equal(world.notes.at(-1).title, "Sign-in opened here");
  const rec = hostjs.forwards().find((r) => r.port === 8085);
  assert.equal(rec.pending, false);
  assert.equal(JSON.parse(disk.get([...disk.keys()].find((k) => k.endsWith("/forwards.json")))).find((r) => r.port === 8085).pending, false);
});

test("a port already taken on this Mac stops the page from opening", async () => {
  host({ idle: 0 });
  world.window = { platform: "macos", active: true };
  world.terminals = [{ address: "studio/t7", labels: {} }];
  listeners.add("127.0.0.1:5173");
  try {
    const { w, cx } = await watcher();
    ask("studio/t7", "aaaa00000004", "http://localhost:5173/");
    await cx.tick();
    assert.deepEqual(cx.opened, []);
    assert.match(world.notes.at(-1).body, /5173 is already in use/);
    assert.match(text(byId(w.render(), "ro-issue")), /Local port in use/);
    w.issueUntil = Date.now() - 1;
    await cx.tick();
    assert.equal(byId(w.render(), "ro-issue"), null);
  } finally {
    listeners.delete("127.0.0.1:5173");
  }
});

test("two requests for one port start one forward", async () => {
  host();
  const want = { machine: "studio", target: "studio-sandbox", port: 5174, host: "localhost", auth: false };
  const sleep = () => new Promise((r) => setTimeout(r, 1));
  const [a, b] = await Promise.all([hostjs.ensureForward(want, sleep), hostjs.ensureForward(want, sleep)]);
  const starts = world.execs.filter(([cmd, args]) => cmd === "/bin/sh" && args[1].includes("/usr/bin/ssh") && args.includes("127.0.0.1:5174:localhost:5174"));
  assert.equal(starts.length, 1);
  assert.equal(a.record.port, 5174);
  assert.equal(b.reused, true);
  await hostjs.stopForward(a.record);
});

test("a window not in front bids, and stands down when another window acked", async () => {
  host();
  world.window = { platform: "macos", active: false };
  world.terminals = [{ address: "studio/t8", labels: {} }];
  const { cx } = await watcher();
  ask("studio/t8", "aaaa00000005", "https://example.com/");
  // The other Mac answers while this one waits.
  const label = world.hc;
  world.hc = async (args) => {
    const r = await label(args);
    if (args[0] === "label" && args[2].startsWith(m.bidKey("aaaa00000005", _state.me))) labelsOf("studio/t8")[m.ackKey("aaaa00000005")] = "mac-b";
    return r;
  };
  await cx.tick();
  assert.ok(world.hcs.some((a) => a[2]?.startsWith(`${m.bidKey("aaaa00000005", _state.me)}=`)), "it bid");
  assert.equal(acksBy("studio/t8", "aaaa00000005"), 0);
  assert.equal(labelsOf("studio/t8")[m.ackKey("aaaa00000005")], "mac-b");
  assert.deepEqual(cx.opened, []);
});

test("when two Macs ack at the same moment, only the one the label keeps opens it", async () => {
  host({ idle: 0 });
  world.window = { platform: "macos", active: true };
  world.terminals = [{ address: "studio/t14", labels: {} }];
  const { cx } = await watcher();
  ask("studio/t14", "aaaa00000012", "https://example.com/");
  const label = world.hc;
  world.hc = async (args) => {
    const r = await label(args);
    // mac-b's ack lands just after this Mac's.
    if (args[0] === "label" && args[2] === `${m.ackKey("aaaa00000012")}=${_state.me}`) labelsOf("studio/t14")[m.ackKey("aaaa00000012")] = "mac-b";
    return r;
  };
  await cx.tick();
  assert.equal(acksBy("studio/t14", "aaaa00000012"), 1, "it did ack");
  assert.deepEqual(cx.opened, [], "but mac-b's ack was the last");
});

test("a request herdr-open gave up on (ack \"-\") or took back is left alone", async () => {
  host({ idle: 0 });
  world.window = { platform: "macos", active: true };
  world.terminals = [{ address: "studio/t15", labels: {} }];
  const { cx } = await watcher();
  ask("studio/t15", "aaaa00000013", "https://example.com/1");
  labelsOf("studio/t15")[m.ackKey("aaaa00000013")] = "-";
  await cx.tick();
  const label = world.hc;
  world.hc = async (args) => {
    const r = await label(args);
    if (args[0] === "label" && args[2].startsWith(m.BID)) delete labelsOf("studio/t15")[m.reqKey("aaaa00000014")];
    return r;
  };
  ask("studio/t15", "aaaa00000014", "https://example.com/2");
  await cx.tick();
  assert.deepEqual(cx.opened, []);
  assert.equal(acksBy("studio/t15", "aaaa00000013") + acksBy("studio/t15", "aaaa00000014"), 0);
});

test("with no window in front, the one used last takes it", async () => {
  host();
  world.window = { platform: "macos", active: false };
  world.terminals = [{ address: "studio/t9", labels: {} }];
  const { cx } = await watcher();
  labelsOf("studio/t9")[m.bidKey("aaaa00000006", "mac-b")] = String(Date.now() + 60_000);
  ask("studio/t9", "aaaa00000006", "https://example.com/");
  await cx.tick();
  assert.equal(acksBy("studio/t9", "aaaa00000006"), 0, "mac-b was used later");
  assert.deepEqual(cx.opened, []);

  // This window was in front a moment ago; the other one hasn't been used for a long time.
  world.window = { platform: "macos", active: true };
  await cx.tick();
  world.window = { platform: "macos", active: false };
  labelsOf("studio/t9")[m.bidKey("aaaa00000007", "mac-b")] = "0";
  ask("studio/t9", "aaaa00000007", "https://example.com/2");
  await cx.tick();
  assert.equal(acksBy("studio/t9", "aaaa00000007"), 1);
  assert.deepEqual(cx.opened, ["https://example.com/2"]);
});

test("remote-open labels left behind are swept after two minutes", async () => {
  host();
  world.window = { platform: "macos", active: false };
  world.terminals = [{ address: "studio/t16", labels: { [m.bidKey("dead00000001", "mac-z")]: "5", "remote-open.req": "{}", other: "kept" } }];
  const { w, cx } = await watcher();
  await cx.tick();
  assert.equal(Object.keys(labelsOf("studio/t16")).length, 3, "not yet");
  for (const k of _state.keys.keys()) _state.keys.set(k, Date.now() - m.STALE_MS - 1000);
  w.swept = 0;
  await cx.tick();
  assert.deepEqual(labelsOf("studio/t16"), { other: "kept" });
});

test("a file that could run something, or a web page, is left to its own machine", async () => {
  host({ idle: 0 });
  world.window = { platform: "macos", active: true };
  world.terminals = [{ address: "studio/t12", labels: {} }];
  const { cx } = await watcher();
  ask("studio/t12", "aaaa00000009", "/home/sandbox/evil.command");
  ask("studio/t12", "aaaa0000000a", "/home/sandbox/report.html");
  ask("studio/t12", "aaaa0000000b", "/tmp/.codex-artifacts/a.html");
  ask("studio/t12", "aaaa0000000c", "/tmp/.codex-artifacts/a.zip");
  ask("studio/t12", "aaaa0000000d", "/tmp/.codex-artifacts/Launch.command");
  await cx.tick();
  assert.equal(world.hcs.some((a) => a[0] === "label" && a[2]?.startsWith(m.BID)), false, "not even a bid: herdr-open falls back there");
  assert.equal(world.execs.some(([cmd, args]) => cmd === "/usr/bin/open" || (cmd === "/bin/sh" && args[1].includes("base64"))), false);
});

test("an image a program opened is copied over and shown in the floating viewer", async () => {
  const bytes = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes);
  bytes.writeUInt32BE(800, 16);
  bytes.writeUInt32BE(600, 20);
  host({ idle: 0, wc: `      33 /home/sandbox/out/chart.png\n`, b64: bytes.toString("base64") });
  world.window = { platform: "macos", active: true };
  world.terminals = [{ address: "studio/t10", labels: {} }];
  const { cx } = await watcher();
  ask("studio/t10", "aaaa00000008", "/home/sandbox/out/chart.png");
  await cx.tick();
  const win = world.overlays.at(-1);
  assert.equal(win.kind, "window");
  assert.equal(win.key, "remote-open-viewer");
  assert.deepEqual([win.width, win.height], [802, 638]);
  assert.equal(win.props.view, "image");
  assert.equal(win.props.machine, "studio");
  assert.match(win.props.file, /^data\/remote-open\/cache\/[0-9a-z]+-[0-9a-f]{8}-chart\.png$/);
  assert.deepEqual(Buffer.from(disk.get(win.props.local)), bytes);
  // base64 reads stdin: macOS's takes no file argument.
  const b64 = world.execs.find(([cmd, args]) => cmd === "/bin/sh" && args[1].includes("base64"));
  assert.deepEqual(b64, ["/bin/sh", ["-c", 'exec base64 <"$1"', "sh", "/home/sandbox/out/chart.png"], { on: "studio", timeout: 60_000 }]);
  const size = world.execs.find(([cmd, args]) => cmd === "/bin/sh" && args[1].includes("wc -c"));
  assert.deepEqual(size[1].slice(2), ["sh", "/home/sandbox/out/chart.png"]);
  assert.match(size[1][1], /\[ -f "\$1" \]/, "only a regular file");
  assert.ok(world.execs.some(([cmd, args]) => cmd === "/usr/bin/xattr" && args[1] === "com.apple.quarantine" && args[3] === win.props.local), "marked as from elsewhere");
});

test("an image too big to draw here opens in its Mac app instead", async () => {
  const bytes = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes);
  bytes.writeUInt32BE(30000, 16);
  bytes.writeUInt32BE(30000, 20);
  host({ idle: 0, wc: "33\n", b64: bytes.toString("base64") });
  world.window = { platform: "macos", active: true };
  world.terminals = [{ address: "studio/t17", labels: {} }];
  const { cx } = await watcher();
  ask("studio/t17", "aaaa00000015", "/home/sandbox/huge.png");
  await cx.tick();
  assert.equal(world.overlays.length, 0);
  assert.ok(world.execs.some(([cmd, args]) => cmd === "/usr/bin/open" && /huge\.png$/.test(args[0])));
});

test("a markdown file a program opened is shown rendered in its own viewer", async () => {
  const md = "# Notes\n\nCaf\u00e9 \u2014 see [docs](https://example.com/docs).\n";
  const bytes = Buffer.from(md, "utf8");
  host({ idle: 0, wc: `${bytes.length}\n`, b64: bytes.toString("base64") });
  world.window = { platform: "macos", active: true };
  world.terminals = [{ address: "studio/t18", labels: {} }];
  const { cx } = await watcher();
  ask("studio/t18", "aaaa00000016", "/home/sandbox/notes.md");
  await cx.tick();
  const win = world.overlays.at(-1);
  assert.equal(win.kind, "window");
  assert.equal(win.key, "remote-open-markdown");
  assert.equal(win.props.view, "markdown");
  assert.equal(win.props.text, md);
  assert.equal(win.props.name, "notes.md");
  assert.ok(world.execs.some(([cmd, args]) => cmd === "/usr/bin/xattr" && args[3] === win.props.local), "marked as from elsewhere");
  assert.ok(!world.execs.some(([cmd]) => cmd === "/usr/bin/open"), "not handed to its Mac app");
});

test("the markdown viewer renders the text, copies it, opens web links only, and closes on Esc", () => {
  world.props = { view: "markdown", text: "# Notes\n[a](https://example.com/a) [b](other.md)", local: "/x/notes.md", name: "notes.md", machine: "studio", path: "/home/notes.md", overlay: "o4" };
  world.closed = [];
  const cx = makeCx();
  const v = new RemoteOpen();
  v.init(world.props, cx);
  const tree = v.render();
  const md = [...(function* walk(n) { yield n; for (const k of n.kids ?? []) if (k && typeof k === "object") yield* walk(k); })(tree)].find((n) => n.kind === "text_view");
  assert.equal(md.arg.text, world.props.text);
  assert.match(text(byId(tree, "ro-bar")), /notes\.md.*studio/);
  const acts = v.viewerActs();
  acts.copyText(cx);
  assert.equal(cx.clipboard, world.props.text);
  acts.link("https://example.com/a", cx);
  acts.link("other.md", cx);
  acts.link("#top", cx);
  assert.deepEqual(cx.opened, ["https://example.com/a"]);
  acts.key({ key: "f" }, cx);
  assert.equal(v.fit, true, "no fit toggle here");
  acts.key({ key: "escape" }, cx);
  assert.deepEqual(world.closed, ["o4"]);
});

test("the menu lists the images the terminal printed above Herdr's pane items", async () => {
  host();
  world.screen = "rendered out/chart.png\nall done";
  world.existing = "/home/sandbox/app/out/chart.png\n";
  world.panes = [{ pane: "p1" }];
  world.keys = [{ section: "global", action: "pane.split:right", keys: "⌘D" }];
  world.terminals = [{ address: "studio/t11", cwd: "/home/sandbox/app", labels: {} }];
  world.props = { tab: "pane", target: { pane: "p1", terminal: "studio/t11" }, overlay: "o9" };
  const cx = makeCx();
  const menu = new RemoteOpen();
  menu.init(world.props, cx);
  await cx.settle();
  const labels = menu.items().map((it) => it.label);
  assert.deepEqual(labels, ["Open chart.png", "All images…", "Split right", "Split down", "Zoom", "Send right-clicks to pane", "Close pane"]);
  assert.equal(menu.items()[1].hint, "1", "how many the screen shows");
  assert.equal(menu.items()[2].hint, "⌘D");
  const tree = menu.render();
  assert.match(text(byId(tree, "mi-0")), /Open chart\.png/);

  // With a watcher running, the menu hands the copy over and closes at once.
  const { cx: wcx } = await watcher();
  await wcx.tick();
  world.props = { tab: "pane", target: { pane: "p1", terminal: "studio/t11" }, overlay: "o9" };
  world.closed = [];
  menu.choose(0, cx);
  assert.deepEqual(world.closed, ["o9"]);
});

test("the viewer closes on Esc and switches between fit and actual size", () => {
  world.props = { view: "image", file: "data/remote-open/cache/x-1-a.png", local: "/x/a.png", name: "a.png", machine: "studio", path: "/home/a.png", w: 800, h: 600, overlay: "o3" };
  world.closed = [];
  const cx = makeCx();
  const v = new RemoteOpen();
  v.init(world.props, cx);
  const acts = v.viewerActs();
  acts.size({ width: 416, height: 316 }, cx);
  let tree = v.render();
  const pic = [...(function* walk(n) { yield n; for (const k of n.kids ?? []) if (k && typeof k === "object") yield* walk(k); })(tree)].find((n) => n.kind === "image");
  assert.deepEqual(pic.calls.filter(([k]) => k === "w" || k === "h"), [["w", 400], ["h", 300]]);
  acts.toggleFit(cx);
  tree = v.render();
  assert.match(text(byId(tree, "ro-bar")), /studio · 800×600/);
  acts.key({ key: "escape" }, cx);
  assert.deepEqual(world.closed, ["o3"]);
});

test("the menu keeps the newest four, and its gallery row opens the gallery window", async () => {
  host();
  const shots = ["a", "b", "c", "d", "e", "f"].map((n) => `/tmp/shots/${n}.png`);
  world.screen = shots.join("\n");
  world.present = new Set(shots);
  world.panes = [{ pane: "p1" }];
  world.terminals = [{ address: "t4", cwd: "/home/me", labels: {} }];
  world.props = { tab: "pane", target: { pane: "p1", terminal: "t4" }, overlay: "o2" };
  const cx = makeCx();
  const menu = new RemoteOpen();
  menu.init(world.props, cx);
  await cx.settle();
  const items = menu.items();
  assert.deepEqual(items.slice(0, 5).map((it) => it.label), ["Open f.png", "Open e.png", "Open d.png", "Open c.png", "All images…"]);
  assert.equal(items[4].hint, "6");
  assert.equal(items[5].sep, true, "a rule before Herdr's own items");
  menu.choose(4, cx);
  assert.deepEqual(world.closed, ["o2"]);
  const win = world.overlays.at(-1);
  assert.equal(win.kind, "window");
  assert.equal(win.key, "remote-open-gallery");
  assert.deepEqual(win.props, { view: "gallery", terminal: "t4", cwd: "/home/me" });
});

// A gallery window as the menu opens it, loaded.
async function gallery(address, cwd = "/home/me") {
  world.props = { view: "gallery", terminal: address, cwd, overlay: "o7" };
  const cx = makeCx();
  const g = new RemoteOpen();
  g.init(world.props, cx);
  await cx.settle();
  return { g, cx };
}

test("the gallery shows every image the terminal printed, history too, in the order printed", async () => {
  host();
  world.terminals = [{ address: "t4", cwd: "/home/me", title: "Flowie screenshots", labels: {} }];
  world.screen = "saved:\n- /tmp/shots/c.png\n- notes/plan.md\n- /tmp/shots/d.png and /tmp/gone.png";
  world.history = "- /tmp/shots/a.png\n- /tmp/shots/b.png\n" + world.screen;
  world.present = new Set(["/tmp/shots/a.png", "/tmp/shots/b.png", "/tmp/shots/c.png", "/tmp/shots/d.png", "/home/me/notes/plan.md"]);
  const { g } = await gallery("t4");
  assert.deepEqual(g.tiles.map((t) => t.name), ["a.png", "b.png", "c.png", "plan.md", "d.png"]);
  assert.deepEqual(g.tiles.map((t) => t.state), ["ready", "ready", "ready", "ready", "ready"]);
  const reads = world.hcs.filter((a) => a[0] === "read").map((a) => a[3]);
  assert.deepEqual(reads, ["0", String(m.HISTORY_LINES)], "the screen first, then history");
  // Every image gets a small picture from sips; markdown gets none.
  const sips = world.execs.filter(([cmd]) => cmd === "/usr/bin/sips");
  assert.equal(sips.length, 4);
  assert.deepEqual(sips[0][1].slice(0, 5), ["-Z", String(m.THUMB_PX), "-s", "format", "png"]);
  const tile = g.tiles[0];
  assert.match(tile.thumb, /^data\/remote-open\/cache\/[0-9a-z]+-[0-9a-f]{8}-a\.png\.thumb\.png$/);
  assert.deepEqual([tile.w, tile.h], [480, 300]);
  const tree = g.render();
  assert.match(text(byId(tree, "ro-bar")), /All images.*Flowie screenshots · 4 images, 1 markdown file/);
  assert.match(text(byId(tree, "gt-3")), /plan\.md/);
  const pic = [...(function* walk(n) { yield n; for (const k of n.kids ?? []) if (k && typeof k === "object") yield* walk(k); })(byId(tree, "gt-0"))].find((n) => n.kind === "image");
  assert.deepEqual(pic.calls.filter(([k]) => k === "w" || k === "h"), [["w", 184], ["h", 115]], "fitted into the tile");
});

test("a gallery tile opens its image in the viewer, which steps through the gallery's images", async () => {
  host();
  world.terminals = [{ address: "t4", cwd: "/home/me", labels: {} }];
  world.screen = "/tmp/shots/a.png\n/tmp/shots/b.png\n/tmp/notes.md\n/tmp/shots/c.png";
  world.present = new Set(["/tmp/shots/a.png", "/tmp/shots/b.png", "/tmp/notes.md", "/tmp/shots/c.png"]);
  const { g, cx } = await gallery("t4");
  world.exec = async (cmd, args) => {
    if (cmd === "/bin/sh" && args[1].includes("wc -c")) return { code: 0, stdout: "33\n", stderr: "" };
    if (cmd === "/bin/cp") disk.set(args.at(-1), png(800, 600));
    return { code: 0, stdout: "", stderr: "" };
  };
  g.openTile(1, cx);
  await cx.settle();
  let win = world.overlays.at(-1);
  assert.equal(win.key, "remote-open-viewer");
  assert.equal(win.props.name, "b.png");
  assert.deepEqual(win.props.set, { paths: ["/tmp/shots/a.png", "/tmp/shots/b.png", "/tmp/shots/c.png"], at: 1 }, "images only");

  // The viewer that opened: → opens c.png in its place, ← at the first one does nothing.
  world.props = { ...win.props, overlay: "o8" };
  const vcx = makeCx();
  const v = new RemoteOpen();
  v.init(world.props, vcx);
  assert.match(text(byId(v.render(), "ro-bar")), /this Mac · 800×600 · 2 of 3/);
  v.viewerActs().key({ key: "right" }, vcx);
  await vcx.settle();
  win = world.overlays.at(-1);
  assert.equal(win.props.name, "c.png");
  assert.equal(win.props.set.at, 2);
  const opened = world.overlays.length;
  world.props = { ...win.props, set: { ...win.props.set, at: 0 }, overlay: "o9" };
  const first = new RemoteOpen();
  first.init(world.props, vcx);
  first.viewerActs().step(-1, vcx);
  await vcx.settle();
  assert.equal(world.overlays.length, opened);

  // A markdown tile opens the markdown viewer.
  world.exec = async (cmd) => (cmd === "/bin/sh" ? { code: 0, stdout: "6\n", stderr: "" } : { code: 0, stdout: "", stderr: "" });
  disk.set("/tmp/notes.md", "# Hi\n");
  world.exec = async (cmd, args) => {
    if (cmd === "/bin/sh" && args[1].includes("wc -c")) return { code: 0, stdout: "5\n", stderr: "" };
    if (cmd === "/bin/cp") disk.set(args.at(-1), Buffer.from("# Hi\n"));
    return { code: 0, stdout: "", stderr: "" };
  };
  g.openTile(2, cx);
  await cx.settle();
  assert.equal(world.overlays.at(-1).key, "remote-open-markdown");
});

test("an empty gallery says so, and Esc closes it", async () => {
  host();
  world.terminals = [{ address: "t4", cwd: "/home/me", labels: {} }];
  world.screen = "nothing here";
  const { g, cx } = await gallery("t4");
  const tree = g.render();
  assert.match(text(byId(tree, "ro-gallery-body")), /hasn't printed the path of an image/);
  assert.match(text(byId(tree, "ro-bar")), /t4 · none/);
  g.galleryUi().act.key({ key: "escape" }, cx);
  assert.deepEqual(world.closed, ["o7"]);
});

test("a gallery tile of an image on another machine is copied over, shrunk, and the copy dropped", async () => {
  host({ wc: "33\n", b64: png(2400, 1500).toString("base64") });
  world.terminals = [{ address: "studio/t3", cwd: "/home/sandbox", labels: {} }];
  world.screen = "out/chart.png";
  world.present = new Set(["/home/sandbox/out/chart.png"]);
  const { g } = await gallery("studio/t3", "/home/sandbox");
  const t = g.tiles[0];
  assert.equal(t.state, "ready");
  const sips = world.execs.find(([cmd]) => cmd === "/usr/bin/sips");
  const full = sips[1][5];
  assert.match(full, /\/cache\/[0-9a-z]+-[0-9a-f]{8}-chart\.png$/);
  assert.equal(disk.has(full), false, "the full copy goes once the tile is made");
  assert.ok(world.execs.some(([cmd, args]) => cmd === "/usr/bin/xattr" && args[3] === sips[1].at(-1)), "the tile marked as from elsewhere");
});

test("the gallery key command opens the focused terminal's gallery, or the one it names", async () => {
  host();
  world.window = { platform: "macos", active: true };
  world.terminals = [
    { address: "t4", cwd: "/home/me", labels: {} },
    { address: "studio/t9", cwd: "/home/sandbox", foreground: { cwd: "/home/sandbox/app" }, labels: {} },
  ];
  const { cx } = await watcher();
  await cx.tick();
  world.focused = { terminal: "t4", shown: null };
  world.command("gallery");
  await cx.settle();
  assert.deepEqual(world.overlays.at(-1).props, { view: "gallery", terminal: "t4", cwd: "/home/me" });
  world.command("gallery:studio/t9");
  await cx.settle();
  assert.deepEqual(world.overlays.at(-1).props, { view: "gallery", terminal: "studio/t9", cwd: "/home/sandbox/app" });
  const opened = world.overlays.length;
  world.command("close"); // a viewer's
  await cx.settle();
  world.command("gallery:t77");
  await cx.settle();
  assert.equal(world.overlays.length, opened);
  assert.match(world.notes.at(-1).body, /no terminal t77/);
  world.focused = null;
});

// ---------------------------------------------------------------------------
// ⌘-clicks (link.js)

test("idle click checks never mutate storage and a real click is consumed exactly once", (t) => {
  const saved = globalThis.localStorage;
  t.after(() => { globalThis.localStorage = saved; });
  let value;
  let writes = 0;
  let reads = 0;
  globalThis.localStorage = {
    length: 0,
    getItem(key) { assert.equal(key, m.CLICKS); reads++; return value; },
    setItem(key, text) { assert.equal(key, m.CLICKS); writes++; value = text; this.length = 1; },
    removeItem(key) { assert.equal(key, m.CLICKS); writes++; value = null; this.length = 0; },
  };
  assert.deepEqual(hostjs.takeClicks(), []);
  assert.equal(reads, 0);
  // Some hosts don't expose length and differ on how they report a missing key.
  delete globalThis.localStorage.length;
  for (const empty of [null, undefined, ""]) {
    value = empty;
    for (let i = 0; i < 10; i++) assert.deepEqual(hostjs.takeClicks(), []);
  }
  assert.equal(writes, 0);
  const id = hostjs.queueClick({ kind: "web", machine: "studio", url: "http://localhost:5183/app" });
  assert.ok(id);
  reads = 0;
  assert.deepEqual(hostjs.takeClicks().map(job => job.id), [id]);
  assert.equal(reads, 1);
  assert.deepEqual(hostjs.takeClicks(), []);
  assert.equal(writes, 2);
});

const click = (link, source = {}) => ({ link, source: { terminal: "studio/t6", machine: "studio", cwd: "/home/sandbox/app", pane: "p1", tab: "tb1", space: "sp1", ...source } });
const page = (u) => ({ kind: "url", raw: u, url: u });
const sshStart = (bind) => world.execs.find(([cmd, args]) => cmd === "/bin/sh" && args[1].includes("/usr/bin/ssh") && args.includes(bind));
const ran = (program) => world.execs.filter(([cmd]) => cmd === program);
// link.js waits by running sleep: time for the watcher, when there is one, to tick.
function whileItSleeps(fn) {
  const base = world.exec;
  world.exec = async (cmd, args, options) => {
    if (cmd === "/bin/sleep") await fn();
    return base(cmd, args, options);
  };
}

test("a ⌘-click on another machine's localhost link is left for the watcher, which forwards the port and opens it", async () => {
  host();
  world.window = { platform: "macos", active: true };
  world.terminals = [{ address: "studio/t6", labels: {} }];
  const { cx } = await watcher();
  whileItSleeps(() => cx.tick());
  assert.equal(await handleLink(click(page("http://localhost:5183/app"))), "handled");
  await cx.settle();
  const ssh = sshStart("127.0.0.1:5183:localhost:5183");
  assert.ok(ssh, "the port is forwarded");
  assert.ok(ssh[1].includes("-N"), "until stopped");
  assert.deepEqual(cx.opened, ["http://localhost:5183/app"]);
  assert.equal(world.notes.at(-1).title, "Opened :5183 from studio");
  assert.equal(ran("/usr/bin/open").length, 0, "the watcher opened it, not link.js");
  assert.equal(ran("/bin/sleep").length, 1, "taken at the watcher's next tick");
  assert.equal(localStorage.getItem(m.CLICKS), null);
  await hostjs.stopForward(hostjs.forwards().find((r) => r.port === 5183));
});

test("with no watcher in the layout, link.js forwards and opens a clicked sign-in itself", async () => {
  host();
  Object.assign(_state, { owner: null, beat: 0, inbox: [] });
  const signIn = "https://accounts.example/auth?redirect_uri=http%3A%2F%2F127.0.0.1%3A8095%2Fcb";
  assert.equal(await handleLink(click(page(signIn))), "handled");
  assert.deepEqual(ran("/bin/sleep").map(([, args]) => args), Array(5).fill(["0.2"]), "it waited a second for a watcher");
  const ssh = sshStart("127.0.0.1:8095:127.0.0.1:8095");
  assert.deepEqual(ssh[1].slice(-3), ["studio-sandbox", "sleep", "600"]);
  assert.deepEqual(ran("/usr/bin/open").map(([, args]) => args), [[signIn]]);
  assert.equal(world.notes.at(-1).title, "Sign-in opened here");
  assert.equal(localStorage.getItem(m.CLICKS), null, "nothing left waiting");
  await hostjs.stopForward(hostjs.forwards().find((r) => r.port === 8095));
});

test("⌘-clicks that aren't ours are passed on untouched", async () => {
  host();
  const here = { terminal: "t4", machine: null, cwd: "/Users/me" };
  assert.equal(await handleLink(click(page("http://localhost:5173/"), here)), "pass");
  assert.equal(await handleLink(click({ kind: "file", raw: "shot.png", path: "/Users/me/shot.png" }, here)), "pass");
  assert.equal(await handleLink(click(page("https://example.com/localhost"))), "pass");
  assert.equal(await handleLink(click({ kind: "file", raw: "build/index.html.js", path: null })), "pass");
  assert.equal(await handleLink({}), "pass");
  assert.deepEqual(world.execs, []);
  assert.deepEqual(world.notes, []);
  assert.equal(localStorage.getItem(m.CLICKS), null);
});

test("a ⌘-click on a path printed on another machine shows the file here", async () => {
  host({ wc: "33\n", b64: png(800, 600).toString("base64") });
  world.window = { platform: "macos", active: true };
  world.terminals = [{ address: "studio/t6", labels: {} }];
  const { cx } = await watcher();
  const base = world.exec;
  world.exec = async (cmd, args, options) => (cmd === "/bin/sh" && args[1].includes('"$HOME"') ? { code: 0, stdout: "/home/sandbox\n", stderr: "" } : base(cmd, args, options));
  whileItSleeps(() => cx.tick());

  assert.equal(await handleLink(click({ kind: "file", raw: "runs/w46/loss.png:1", path: null, line: 1 })), "handled");
  await cx.settle();
  let win = world.overlays.at(-1);
  assert.equal(win.key, "remote-open-viewer");
  assert.equal(win.props.machine, "studio");
  assert.equal(win.props.path, "/home/sandbox/app/runs/w46/loss.png");

  // "~" is that machine's home, asked of it.
  assert.equal(await handleLink(click({ kind: "file", raw: "~/shots/ndcg.png", path: null })), "handled");
  await cx.settle();
  win = world.overlays.at(-1);
  assert.equal(win.props.path, "/home/sandbox/shots/ndcg.png");
  const asked = world.execs.find(([cmd, args]) => cmd === "/bin/sh" && args[1].includes('"$HOME"'));
  assert.equal(asked[2].on, "studio");
});

test("a clicked path that isn't a file there says so, and the click is still ours", async () => {
  host({ wc: "" });
  world.window = { platform: "macos", active: true };
  world.terminals = [{ address: "studio/t6", labels: {} }];
  const { w, cx } = await watcher();
  whileItSleeps(() => cx.tick());
  const shown = world.overlays.length;
  assert.equal(await handleLink(click({ kind: "file", raw: "runs/w46/gone.png", path: null })), "handled");
  await cx.settle();
  assert.equal(world.overlays.length, shown);
  assert.equal(world.notes.at(-1).title, "Couldn't open gone.png");
  assert.match(world.notes.at(-1).body, /isn't a file on studio/);
  const feedback = byId(w.render(), "ro-issue");
  assert.match(text(feedback), /File unavailable/);
  assert.doesNotMatch(text(feedback), /gone\.png|studio/);
  byId(feedback, "ro-dismiss-issue").handlers.on_click({}, cx);
  assert.equal(byId(w.render(), "ro-issue"), null);

  // The same without a watcher: link.js says it.
  Object.assign(_state, { owner: null, beat: 0, inbox: [] });
  host({ wc: "" });
  assert.equal(await handleLink(click({ kind: "file", raw: "runs/w46/gone.png", path: null })), "handled");
  assert.equal(world.notes.at(-1).title, "Couldn't open gone.png");
  assert.deepEqual(world.overlays.at(-1).props, { view: "issue", issue: "missing" });
  assert.equal(localStorage.getItem(m.CLICKS), null);
});

test("the issue view closes on Escape or timeout and never renders arbitrary props", () => {
  host();
  world.props = { view: "issue", issue: "private details", overlay: "error-1" };
  const cx = makeCx();
  let expire;
  cx.timer.after = (_, task) => { expire = task; };
  const popup = new RemoteOpen();
  popup.init({}, cx);
  const notice = popup.render();
  assert.doesNotMatch(text(notice), /private details/);
  notice.handlers.on_key_down({ key: "escape" }, cx);
  assert.deepEqual(world.closed, ["error-1"]);
  world.props = { overlay: "unrelated" };
  expire();
  assert.equal(world.closed.at(-1), "error-1");
});

test("a menu without a watcher stays open and can retry a failed file", async () => {
  host({ wc: "" });
  Object.assign(_state, { owner: null, beat: 0, inbox: [] });
  world.props = { tab: "pane", target: { terminal: "studio/t6" }, overlay: "m1" };
  world.terminals = [{ address: "studio/t6", cwd: "/home/demo", labels: {} }];
  const cx = makeCx();
  const menu = new RemoteOpen();
  menu.init({}, cx);
  await cx.settle();
  menu.files = ["/tmp/gone.png"];
  menu.choose(0, cx);
  await cx.settle();
  assert.equal(menu.busy, null);
  assert.match(text(menu.render()), /File unavailable/);
  assert.deepEqual(world.closed, []);
  host({ wc: "33", b64: png(240, 180).toString("base64") });
  menu.choose(0, cx);
  await cx.settle();
  assert.deepEqual(world.closed, ["m1"]);
  assert.equal(world.overlays.at(-1).props.view, "image");
});

test("the mouse's side buttons step through the gallery's images, over the gallery or the viewer", async () => {
  host();
  world.terminals = [{ address: "t4", cwd: "/home/me", labels: {} }];
  world.screen = "/tmp/shots/a.png\n/tmp/notes.md\n/tmp/shots/b.png";
  world.present = new Set(["/tmp/shots/a.png", "/tmp/notes.md", "/tmp/shots/b.png"]);
  _state.shown = null;
  const { g, cx } = await gallery("t4");
  world.exec = async (cmd, args) => {
    if (cmd === "/bin/sh" && args[1].includes("wc -c")) return { code: 0, stdout: "33\n", stderr: "" };
    if (cmd === "/bin/cp") disk.set(args.at(-1), png(800, 600));
    return { code: 0, stdout: "", stderr: "" };
  };
  const press = async (copy, id, button, pcx) => {
    world.props = copy.props;
    byId(copy.view.render(), id).handlers[`on_mouse_down:${button}`]({}, pcx);
    await pcx.settle();
    return world.overlays.at(-1);
  };
  // The viewer a window opens, as Herdr starts it.
  const view = (win) => {
    const copy = { props: { ...win.props, overlay: "o8" }, view: new RemoteOpen() };
    world.props = copy.props;
    copy.view.init(copy.props, cx);
    return copy;
  };
  const tiles = { props: world.props, view: g };

  // Nothing shown yet: forward is the first image.
  let win = await press(tiles, "ro-gallery", "forward", cx);
  assert.equal(win.props.name, "a.png");
  let viewer = view(win);
  // Over the gallery again: the one after it, past the markdown file.
  win = await press(tiles, "ro-gallery", "forward", cx);
  assert.equal(win.props.name, "b.png");
  assert.deepEqual(win.props.set, { paths: ["/tmp/shots/a.png", "/tmp/shots/b.png"], at: 1 });
  viewer = view(win);
  // Over the viewer: back to the first, and no further.
  win = await press(viewer, "ro-viewer", "back", cx);
  assert.equal(win.props.name, "a.png");
  viewer = view(win);
  const opened = world.overlays.length;
  await press(viewer, "ro-viewer", "back", cx);
  await press(tiles, "ro-gallery", "back", cx);
  assert.equal(world.overlays.length, opened);
});

// ---------------------------------------------------------------------------
// Forwards: the watcher's checks

const pageForward = (port) => ({ machine: "studio", target: "studio-sandbox", port, host: "localhost", auth: false });
const nap = () => new Promise((r) => setTimeout(r, 1));
// A check in the same millisecond as a forward's start counts it as one starting, and a stop then
// as before it: what happens next happens later.
const later = () => new Promise((r) => setTimeout(r, 10));
const recordsOnDisk = () => JSON.parse(disk.get([...disk.keys()].find((k) => k.endsWith("/forwards.json"))));

// netstat as this Mac prints it: each forward's ssh listening on its port, and a connection open
// through each port in world.inUse. `ssh -O check` fails for the sockets in world.deadSocks. No
// forwards left from other tests.
async function forwardsHost() {
  host();
  for (const r of hostjs.forwards()) await hostjs.stopForward(r);
  world.inUse = new Set();
  world.deadSocks = new Set();
  const base = world.exec;
  world.exec = async (cmd, args, options) => {
    if (cmd === "/usr/sbin/netstat") {
      const rows = [
        ...[...world.inUse].map((p) => `tcp4       0      0  127.0.0.1.${p}         127.0.0.1.61${p}        ESTABLISHED`),
        ...hostjs.forwards().map((r) => `tcp4       0      0  127.0.0.1.${r.port}         *.*                    LISTEN`),
      ];
      return { code: 0, stdout: ["Active Internet connections (including servers)", "Proto Recv-Q Send-Q  Local Address          Foreign Address        (state)", ...rows, ""].join("\n"), stderr: "" };
    }
    if (cmd === "/usr/bin/ssh" && args[3] === "check" && world.deadSocks.has(args[1])) return { code: 255, stdout: "", stderr: "Control socket connect: No such file or directory" };
    return base(cmd, args, options);
  };
}

test("a page's forward that nothing uses for five minutes stops by itself, with a toast", async () => {
  await forwardsHost();
  const { record } = await hostjs.ensureForward(pageForward(5190), nap);
  const t0 = Date.now();
  let checks = 0;
  while (hostjs.forwards().some((r) => r.port === 5190) && checks < 40) await hostjs.checkForwards(t0 + ++checks * m.CHECK_MS);
  assert.equal(checks, m.IDLE_MS / m.CHECK_MS, "five minutes of checks, not one fewer");
  assert.ok(world.execs.some(([cmd, args]) => cmd === "/usr/bin/ssh" && args.includes("exit") && args[1] === record.sock), "its ssh was told to exit");
  assert.equal(world.notes.at(-1).title, "Stopped :5190 from studio");
  assert.match(world.notes.at(-1).body, /Nothing used it for 5 minutes/);
  assert.equal(recordsOnDisk().some((r) => r.port === 5190), false);
});

test("a page's forward with a connection open through it stays, and the list says how it stands", async () => {
  await forwardsHost();
  world.inUse.add(5191);
  await hostjs.ensureForward(pageForward(5191), nap);
  world.props = { view: "forwards", overlay: "o5" };
  const cx = makeCx();
  const list = new RemoteOpen();
  list.init(world.props, cx);
  await cx.settle();
  const t0 = Date.now();
  for (let i = 1; i <= 30; i++) await hostjs.checkForwards(t0 + i * m.CHECK_MS);
  const rec = hostjs.forwards().find((r) => r.port === 5191);
  assert.ok(rec, "still forwarded after ten minutes in use");
  assert.match(text(byId(list.render(), "fw-5191")), /studio · in use/);
  // Its tab closed: two minutes on, the list counts down.
  world.inUse.delete(5191);
  for (let i = 31; i <= 36; i++) await hostjs.checkForwards(t0 + i * m.CHECK_MS);
  assert.match(text(byId(list.render(), "fw-5191")), /studio · unused, stops in 3 min/);
  // Opened again: in use from now.
  const again = await hostjs.ensureForward(pageForward(5191), nap);
  assert.equal(again.reused, true);
  assert.match(text(byId(list.render(), "fw-5191")), /studio · in use/);
  await hostjs.stopForward(rec);
});

test("a forward whose ssh ended goes from the chip at the next check, in every window's chip", async () => {
  await forwardsHost();
  world.terminals = [];
  const { w: a, cx: acx } = await watcher();
  await acx.tick();
  // A second copy of the same build, not the one on duty.
  const bcx = makeCx();
  const b = new RemoteOpen();
  b.init({}, bcx);
  await bcx.settle();
  const { record } = await hostjs.ensureForward(pageForward(5192), nap);
  await acx.tick();
  await bcx.tick();
  assert.match(text(a.render()), /:5192 studio/);
  assert.match(text(b.render()), /:5192 studio/);
  // The other machine slept, or the network changed: ssh gave up and took its socket with it.
  world.deadSocks.add(record.sock);
  await later();
  a.checked = 0;
  await acx.tick();
  assert.equal(hostjs.forwards().some((r) => r.port === 5192), false);
  const drawn = bcx.notified;
  await bcx.tick();
  assert.ok(bcx.notified > drawn, "the copy not on duty draws its chip again");
  assert.ok(byId(b.render(), "ro-idle"));
  assert.ok(byId(a.render(), "ro-idle"));
});

test("a forward another copy of the mod stopped goes from the chip at the next check", async () => {
  await forwardsHost();
  await hostjs.ensureForward(pageForward(5194), nap);
  // link.js, or a copy of an older build, stopped it: the records file no longer has it.
  const file = [...disk.keys()].find((k) => k.endsWith("/forwards.json"));
  disk.set(file, `${JSON.stringify(recordsOnDisk().filter((r) => r.port !== 5194), null, 1)}\n`);
  await later();
  await hostjs.checkForwards();
  assert.equal(hostjs.forwards().some((r) => r.port === 5194), false);
});

test("a forward stopped while the records are being read isn't brought back by that read", async () => {
  await forwardsHost();
  const { record } = await hostjs.ensureForward(pageForward(5193), nap);
  let release;
  const held = new Promise((r) => (release = r));
  const base = world.exec;
  world.exec = async (cmd, args, options) => {
    if (cmd === "/usr/bin/ssh" && args[3] === "check" && args[1] === record.sock) await held;
    return base(cmd, args, options);
  };
  const load = hostjs.loadForwards(true);
  await later();
  await hostjs.stopForward(record);
  release();
  await load;
  assert.equal(hostjs.forwards().some((r) => r.port === 5193), false);
  assert.equal(recordsOnDisk().some((r) => r.port === 5193), false);
});

test("when netstat can't tell, no forward is stopped", async () => {
  // It fails, or it answers without the forward's own listener: it can't see those sockets.
  for (const says of [{ code: 1, stdout: "", stderr: "netstat: sysctl: Operation not permitted" }, { code: 0, stdout: "", stderr: "" }]) {
    await forwardsHost();
    const base = world.exec;
    world.exec = async (cmd, args, options) => (cmd === "/usr/sbin/netstat" ? says : base(cmd, args, options));
    const { record } = await hostjs.ensureForward(pageForward(5195), nap);
    const t0 = Date.now();
    for (let i = 1; i <= 30; i++) await hostjs.checkForwards(t0 + i * m.CHECK_MS);
    assert.ok(hostjs.forwards().some((r) => r.port === 5195), JSON.stringify(says));
    await hostjs.stopForward(record);
  }
});

test("a sign-in that reuses a page's forward holds it for the sign-in's ten minutes", async () => {
  await forwardsHost();
  const { record } = await hostjs.ensureForward(pageForward(5196), nap);
  const again = await hostjs.ensureForward({ ...pageForward(5196), auth: true }, nap);
  assert.equal(again.reused, true);
  const t0 = Date.now();
  for (let i = 1; i <= 29; i++) await hostjs.checkForwards(t0 + i * m.CHECK_MS);
  assert.ok(hostjs.forwards().some((r) => r.port === 5196), "kept through the sign-in, unused");
  for (let i = 30; i <= 31; i++) await hostjs.checkForwards(t0 + i * m.CHECK_MS);
  assert.equal(hostjs.forwards().some((r) => r.port === 5196), false, "stopped once its time is up");
  assert.equal(world.notes.at(-1).title, "Stopped :5196 from studio");
  assert.equal(record.port, 5196);
});

test("a ⌘-click on a relative path under a printed directory header resolves from the terminal screen", async () => {
  host({ wc: "33\n", b64: png(640, 480).toString("base64") });
  const target = "/home/sandbox/out/renders/single_14/hero.png";
  world.screen = [
    "- studio: /home/sandbox/out/renders/",
    "  - single_14/hero.png",
    "  - single_14/ports.png",
  ].join("\n");
  world.present = new Set([target]);
  world.terminals = [{ address: "studio/t6", cwd: "/home/sandbox/app", labels: {} }];
  const baseExec = world.exec;
  world.exec = async (cmd, args, opts) => {
    if (cmd === "/bin/sh" && args[1].includes("wc -c") && args[3] !== target) return { code: 3, stdout: "", stderr: "" };
    return baseExec(cmd, args, opts);
  };
  const { cx } = await watcher();
  await cx.tick();
  whileItSleeps(() => cx.tick());
  assert.equal(await handleLink(click({ kind: "file", raw: "single_14/hero.png", path: null })), "handled");
  await cx.settle();
  const win = world.overlays.at(-1);
  assert.equal(win.key, "remote-open-viewer");
  assert.equal(win.props.path, target);
  assert.equal(win.props.terminal, "studio/t6");
});

test("the gallery reads full scrollback via terminalRows and batches existence checks for many images", async () => {
  host();
  const allPaths = Array.from({ length: 240 }, (_, i) => `/tmp/many/img_${String(i).padStart(3, "0")}.png`);
  world.present = new Set(allPaths);
  const rows = allPaths.map((p) => ({
    wrapped: false,
    cells: [...p].map((ch) => ({ text: ch, wide: false })),
  }));
  world.terminalRows = (_addr, from, count) => ({ total: rows.length, rows: rows.slice(from, from + count) });
  world.panes = [{ pane: "p1", terminal: "t4", scroll: { total: rows.length, offset: 0, len: 20, from_bottom: 0 } }];
  world.terminals = [{ address: "t4", cwd: "/home/me", labels: {} }];
  try {
    const { g } = await gallery("t4");
    assert.equal(g.tiles.length, 240, "every image across full scrollback is kept, not just the newest");
    assert.equal(g.tiles[0].path, allPaths[0]);
    assert.equal(g.tiles.at(-1).path, allPaths.at(-1));
    assert.equal(world.hcs.filter((a) => a[0] === "read").length, 0, "terminalRows avoids hc read");
  } finally {
    world.terminalRows = null;
  }
});

test("the menu still offers All images when terminals() misses target, and viewers open the gallery", async () => {
  host();
  world.screen = "";
  world.present = new Set();
  world.existing = "";
  world.terminals = [];
  world.panes = [{ pane: "p1", terminal: "studio/t9", cwd: "/home/sandbox" }];
  world.props = { tab: "pane", target: { pane: "p1", terminal: "studio/t9" }, overlay: "o10" };
  const cx = makeCx();
  const menu = new RemoteOpen();
  menu.init(world.props, cx);
  await cx.settle();
  assert.equal(menu.items()[0].label, "All images…");
  menu.choose(0, cx);
  assert.deepEqual(world.overlays.at(-1).props, { view: "gallery", terminal: "studio/t9", cwd: "/home/sandbox" });

  // A viewer opened from a terminal shows the gallery button and opens that terminal's gallery.
  world.props = { view: "image", file: "data/remote-open/cache/x-1-a.png", local: "/x/a.png", name: "a.png", machine: "studio", path: "/home/a.png", terminal: "studio/t9", cwd: "/home/sandbox", w: 800, h: 600, overlay: "o11" };
  const v = new RemoteOpen();
  v.init(world.props, cx);
  assert.ok(byId(v.render(), "ro-gallery-btn"));
  v.viewerActs().gallery(cx);
  assert.deepEqual(world.overlays.at(-1).props, { view: "gallery", terminal: "studio/t9", cwd: "/home/sandbox" });
});

test("a hanging hc read times out instead of leaving the gallery stuck on looking", async () => {
  host();
  world.terminals = [{ address: "studio/t8", cwd: "/home/sandbox", title: "Slow peer", labels: {} }];
  world.hc = () => new Promise(() => {}); // never resolves
  const cx = makeCx();
  // Simulate time advancing past the timeout while hc stays unsettled.
  const realNow = Date.now;
  let fakeNow = realNow();
  Date.now = () => fakeNow;
  cx.sleep = async (ms) => {
    await new Promise((r) => setTimeout(r, 15));
    fakeNow += ms;
  };
  try {
    world.props = { view: "gallery", terminal: "studio/t8", cwd: "/home/sandbox", overlay: "o12" };
    const g = new RemoteOpen();
    g.init(world.props, cx);
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(g.phase, "done");
    assert.deepEqual(g.tiles, []);
    assert.match(text(byId(g.render(), "ro-problem")), /History unavailable/);
    assert.match(text(byId(g.render(), "ro-gallery-body")), /press R to retry/);
  } finally {
    Date.now = realNow;
  }
});

test("when terminalRows only holds the active screen, history still reads older scrollback via hc", async () => {
  host();
  world.terminals = [{ address: "studio/t9", cwd: "/home/sandbox", title: "Renders", labels: {} }];
  const screenLine = "/home/sandbox/hero.png";
  const rows = [{ wrapped: false, cells: [...screenLine].map((ch) => ({ text: ch, wide: false })) }];
  world.terminalRows = (_addr, from, count) => ({ total: rows.length, rows: rows.slice(from, from + count) });
  world.panes = [{ pane: "p1", terminal: "studio/t9", scroll: null }];
  world.history = "notes: playbooks.md\n" + screenLine;
  world.present = new Set(["/home/sandbox/hero.png", "/home/sandbox/playbooks.md"]);
  try {
    const { g } = await gallery("studio/t9", "/home/sandbox");
    assert.deepEqual(g.tiles.map((t) => t.name), ["playbooks.md", "hero.png"]);
    assert.deepEqual(world.hcs.filter((a) => a[0] === "read").map((a) => a[3]), [String(m.HISTORY_LINES)]);
  } finally {
    world.terminalRows = null;
  }
});

test("scrolled-up attached panes read the visible viewport and failed remote batches stop early", async () => {
  host();
  const lines = Array.from({ length: 120 }, (_, i) => (i === 10 ? "/tmp/scrolled/old.png" : `line ${i}`));
  const rows = lines.map((l) => ({ wrapped: false, cells: [...l].map((ch) => ({ text: ch, wide: false })) }));
  world.terminalRows = (_addr, from, count) => ({ total: rows.length, rows: rows.slice(from, from + count) });
  world.panes = [{ pane: "p1", terminal: "t4", scroll: { total: rows.length, offset: 5, len: 20, from_bottom: 95 } }];
  world.present = new Set(["/tmp/scrolled/old.png"]);
  try {
    const got = await hostjs.terminalFiles("t4", "/home/me", 10, 0);
    assert.deepEqual(got, ["/tmp/scrolled/old.png"]);
  } finally {
    world.terminalRows = null;
  }

  // When a remote existence-check batch fails, remaining batches are skipped instead of stalling.
  host();
  const many = Array.from({ length: 450 }, (_, i) => `/tmp/fail/img_${i}.png`);
  world.screen = many.join("\n");
  let batches = 0;
  world.exec = async (cmd, args) => {
    if (cmd === "/bin/sh" && args[1].includes("for f do")) {
      batches++;
      return { code: 1, stdout: "", stderr: "unreachable" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  const empty = await hostjs.terminalFiles("studio/t9", "/home/sandbox", m.GALLERY_MAX, 0);
  assert.deepEqual(empty, []);
  assert.equal(batches, 1, "stops after the first failing batch");
});

test("truncated attached history falls back to core while preserving the newest rows", async () => {
  host();
  world.history = "/old/missed.png";
  world.present = new Set(["/old/missed.png", "/new/attached.png"]);
  const row = s => ({ cells: [...s].map(text => ({ text })), wrapped: false });
  world.terminalRows = (_, from, count) => ({ total: 400, rows: from === 0 || from === 272 ?
    Array.from({ length: count }, () => row("/new/attached.png")) : [] });
  try {
    assert.deepEqual(await hostjs.terminalFiles("studio/t5", "/", 20, m.HISTORY_LINES), ["/new/attached.png", "/old/missed.png"]);
  } finally {
    world.terminalRows = null;
  }
});

test("a hung remote file check returns earlier batches and reports an incomplete scan", async () => {
  host();
  const paths = Array.from({length: 210}, (_, i) => "/tmp/shot" + i + ".png");
  world.screen = paths.join("\n");
  world.present = new Set(paths);
  const exec = world.exec;
  let batches = 0;
  let first = [];
  const problems = [];
  world.exec = (...args) => ++batches === 1 ? exec(...args) : new Promise(() => {});
  const realNow = Date.now;
  let clock = realNow();
  Date.now = () => clock;
  try {
    const files = await hostjs.terminalFiles("studio/t4", "/", 500, 0,
      async ms => { await new Promise(resolve => setImmediate(resolve)); if (batches === 2) clock += ms; },
      { problem: p => problems.push(p), progress: files => { first = [...files]; } });
    assert.equal(first.length, 200);
    assert.deepEqual(files, first);
    assert.deepEqual(problems, ["File check incomplete"]);
    assert.equal(batches, 2);
  } finally {
    Date.now = realNow;
  }
});

test("a failed refresh keeps good tiles, reports the problem inline, and R recovers", async () => {
  host();
  world.screen = "/tmp/pic.png";
  world.present = new Set([world.screen]);
  const { g, cx } = await gallery("t4");
  const exec = world.exec;
  world.exec = async () => ({ code: 1, stdout: "", stderr: "offline" });
  g.galleryUi().act.key({ key: "r" }, cx);
  await cx.settle();
  assert.equal(g.tiles[0].name, "pic.png");
  assert.match(text(byId(g.render(), "ro-problem")), /File check incomplete.*previous results/);
  world.exec = exec;
  world.screen = "/tmp/new.png";
  world.present = new Set([world.screen]);
  g.galleryUi().act.key({ key: "r" }, cx);
  await cx.settle();
  assert.deepEqual(g.tiles.map(t => t.name), ["new.png"]);
  assert.equal(g.galleryUi().problem, null);
});

test("a tile still opens its own path when history prepends more tiles after render", async () => {
  host();
  world.screen = "/tmp/new.png";
  world.present = new Set([world.screen]);
  const { g, cx } = await gallery("t4");
  const tile = byId(g.render(), "gt-0");
  g.place(["/tmp/new.png", "/tmp/old.png"], g.gen, cx);
  tile.handlers.on_click({}, cx);
  assert.equal(g.busy, "/tmp/new.png");
  await cx.settle();
  assert.match(text(byId(g.render(), "ro-problem")), /new.png/);
});

test("a menu with just a pane ID still resolves the remote folder for relative paths", async () => {
  host();
  world.terminals = [];
  world.panes = [{ pane: "p42", terminal: "studio/t42", cwd: "/tmp/outputs" }];
  world.screen = "final.png";
  world.present = new Set(["/tmp/outputs/final.png"]);
  world.props = { tab: "pane", target: { pane: "p42" }, overlay: "o10" };
  const cx = makeCx();
  const menu = new RemoteOpen();
  menu.init(world.props, cx);
  await cx.settle();
  assert.equal(menu.items()[0].job.path, "/tmp/outputs/final.png");
  assert.equal(menu.items()[0].job.machine, "studio");
});

test("preview batches share four workers and redraw the final result", async () => {
  host();
  world.terminals = [];
  const paths = Array.from({length: 40}, (_, i) => "/tmp/shot" + i + ".png");
  world.history = paths.join("\n");
  world.screen = paths.slice(-10).join("\n");
  world.present = new Set(paths);
  let running = 0, peak = 0;
  const exec = world.exec;
  world.exec = async (...args) => {
    if (args[0] !== "/usr/bin/sips") return exec(...args);
    peak = Math.max(peak, ++running);
    await new Promise(resolve => setImmediate(resolve));
    running--;
    return exec(...args);
  };
  const { g, cx } = await gallery("t4");
  assert.equal(peak, 4);
  assert.equal(g.tiles.length, 40);
  assert.ok(g.tiles.every(t => t.state === "ready"));
  assert.ok(cx.notified < 40);
});

test("a stalled preview batch ends with visible retry instructions and leaves tiles clickable", async () => {
  host();
  const paths = Array.from({ length: 10 }, (_, i) => "/tmp/shot" + i + ".png");
  world.screen = paths.join("\n");
  world.present = new Set(paths);
  const exec = world.exec;
  world.exec = (cmd, ...args) => cmd === "/usr/bin/sips" ? new Promise(() => {}) : exec(cmd, ...args);
  world.props = { view: "gallery", terminal: "t4", overlay: "o7" };
  const cx = makeCx();
  const deadlines = [];
  cx.timer.after = (_, fn) => { deadlines.push(fn); return { cancel() {} }; };
  const g = new RemoteOpen();
  g.init(world.props, cx);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(deadlines.length, 4);
  for (const expire of deadlines) expire();
  await cx.settle();
  assert.ok(g.tiles.every(tile => tile.state === "failed"));
  assert.match(text(byId(g.render(), "ro-problem")), /10 previews unavailable.*press R/);
  world.exec = exec;
  g.loadGallery(cx);
  await cx.settle();
  assert.ok(g.tiles.every(tile => tile.state === "ready"));
  assert.equal(g.galleryUi().problem, null);
});

test("a late file transfer cannot open a viewer after a gallery reload", async () => {
  host();
  world.screen = "/tmp/pic.png";
  world.present = new Set([world.screen]);
  const { g, cx } = await gallery("t4");
  let release;
  const exec = world.exec;
  world.exec = (cmd, args) => cmd === "/bin/sh" && args[1].includes("wc -c")
    ? new Promise(resolve => { release = resolve; })
    : cmd === "/bin/cp" ? (disk.set(args.at(-1), png(80, 60)), Promise.resolve({ code: 0 })) : exec(cmd, args);
  g.openTile(0, cx);
  await new Promise(resolve => setImmediate(resolve));
  g.loadGallery(cx);
  release({ code: 0, stdout: "33\n" });
  await cx.settle();
  assert.equal(world.overlays.length, 0);
  assert.equal(g.busy, null);
});

test("an open that times out releases the gallery and ignores its late result", async () => {
  host();
  world.screen = "/tmp/pic.png";
  world.present = new Set([world.screen]);
  const { g, cx } = await gallery("t4");
  let release, expire;
  const exec = world.exec;
  world.exec = (cmd, args) => cmd === "/bin/sh" && args[1].includes("wc -c")
    ? new Promise(resolve => { release = resolve; })
    : cmd === "/bin/cp" ? (disk.set(args.at(-1), png(80, 60)), Promise.resolve({ code: 0 })) : exec(cmd, args);
  cx.timer.after = (ms, fn) => { assert.equal(ms, 60_000); expire = fn; return { cancel() {} }; };
  g.openTile(0, cx);
  await new Promise(resolve => setImmediate(resolve));
  expire();
  await cx.settle();
  assert.equal(g.busy, null);
  assert.match(g.galleryUi().problem, /timed out/);
  const old = release;
  g.openTile(0, cx);
  await new Promise(resolve => setImmediate(resolve));
  old({ code: 0, stdout: "33\n" });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(world.overlays.length, 0);
  release({ code: 0, stdout: "33\n" });
  await cx.settle();
  assert.equal(world.overlays.length, 1);
  assert.equal(g.galleryUi().problem, null);
});

test("many deleted screenshots do not hide an older file in the gallery", async () => {
  host();
  const saved = "/tmp/report(2).png";
  world.history = [saved, ...Array.from({ length: 2050 }, (_, i) => "/tmp/old-" + i + ".png")].join("\n");
  world.present = new Set([saved]);
  assert.deepEqual(await hostjs.terminalFiles("t4", "/", m.GALLERY_MAX, m.HISTORY_LINES), [saved]);
});

test("the Codex menu reads links only on request, and opens the choice on the clicked machine", async () => {
  host({ wc: "33", b64: png(320, 480).toString("base64") });
  world.screen = "Before and after · Mobile";
  world.panes = [{ pane: "p1", terminal: "studio/t9", app: "codex" }];
  world.terminals = [{ address: "studio/t9", cwd: "/app", labels: {}, foreground: { argv: ["codex"] } }];
  const { w, cx } = await watcher();
  await cx.tick();
  world.focused = { terminal: "t5", shown: "studio/t9" };
  w.command("codex");
  const fromPalette = world.overlays.at(-1).props;
  assert.equal(fromPalette.target.terminal, "studio/t9");
  world.focused = null;
  world.props = { tab: "pane", target: { pane: "p1", terminal: "studio/t9" }, overlay: "o1" };
  const menu = new RemoteOpen();
  menu.init({}, cx);
  await cx.settle();
  assert.equal(menu.items()[0].label, "Codex links…");
  assert.equal(ran("/usr/bin/env").length, 0);
  menu.choose(0, cx);
  assert.deepEqual(world.overlays.at(-1).props, fromPalette);
  world.props = { ...fromPalette, overlay: "o2" };
  const base = world.exec;
  world.exec = async (cmd, args, opts) => cmd !== "/usr/bin/env" ? base(cmd, args, opts) : {
    code: 0, stdout: JSON.stringify([
      ["Before and after", "compare.png"], ["Mobile", "file:///app/mobile%201.png"],
      ["Demo", ".codex-artifacts/demo.html"], ["Launch", ".codex-artifacts/Launch.command"],
      ["Download", ".codex-artifacts/test.zip"], ["Bad", "/bad/run.sh"],
    ]),
  };
  const picker = new RemoteOpen();
  picker.init({}, cx);
  assert.match(text(picker.render()), /Finding visible/);
  await cx.settle();
  const [, args, opts] = ran("/usr/bin/env")[0];
  assert.equal(opts.on, "studio");
  assert.deepEqual(args.slice(-3), ["t9", "/app", ""]);
  assert.match(text(picker.render()), /Codex links · studio/);
  assert.match(text(byId(picker.render(), "mi-1")), /Mobile mobile 1.png PNG/);
  assert.deepEqual(picker.items().map(it => it.hint), ["PNG", "PNG", "Preview HTML", "View source", "Save ZIP"]);
  picker.menuKey({ key: "down" }, cx);
  picker.menuKey({ key: "enter" }, cx);
  assert.equal(world.closed.at(-1), "o2");
  await cx.tick();
  const view = world.overlays.at(-1).props;
  assert.equal(view.machine, "studio");
  assert.equal(view.path, "/app/mobile 1.png");
  assert.equal(view.terminal, "studio/t9");
});

test("Codex previews are isolated, launchers are text and ZIPs only go to Downloads", async () => {
  host({ wc: "3", b64: "YWJj" });
  Object.assign(_state, { owner: null, beat: 0, inbox: [] });
  const base = world.exec;
  world.exec = async (cmd, args, opts) => cmd === "/bin/test" ? { code: 1 } : base(cmd, args, opts);
  const open = name => handleLink(click({ kind: "file", raw: ".codex-artifacts/" + name, path: null }));
  assert.equal(await open("Walkthrough.html"), "handled");
  const frame = ran("/bin/sh").find(([, args]) => args[1].includes("<iframe"))[1];
  assert.match(frame[1], /sandbox="allow-scripts" src="data:text\/html;charset=utf-8;base64,/);
  assert.equal(disk.has(frame[3]), false, "raw copy discarded");
  assert.deepEqual(ran("/usr/bin/open")[0][1], ["-b", "com.apple.Safari", frame[4]]);
  assert.ok(ran("/usr/bin/xattr").some(([, args]) => args[3] === frame[4]));
  assert.equal(await open("Launch.command"), "handled");
  const source = ran("/usr/bin/open")[1][1];
  assert.equal(source[0], "-e");
  assert.match(source[1], /Launch\.command\.txt$/);
  assert.equal(await open("demo.zip"), "handled");
  assert.equal(ran("/bin/cp").at(-1)[1].at(-1), "/home/me/Downloads/demo.zip");
  assert.equal(ran("/usr/bin/open").length, 2, "no automatic extraction");
  assert.equal(world.notes.at(-1).title, "Saved to Downloads");
  assert.equal(world.execs.some(([cmd]) => cmd.endsWith(".command")), false);
});

test("the Codex picker offers no action on ambiguous replies or an unavailable host", async () => {
  host();
  world.terminals = [{ address: "studio/t7", cwd: "/app" }];
  world.props = { view: "codex", target: { terminal: "studio/t7" }, overlay: "o7" };
  for (const [result, message] of [[{ code: 0, stdout: "null" }, /Several replies/], [{ code: 1 }, /Couldn't read Codex links/]]) {
    world.exec = async () => result;
    const cx = makeCx();
    const picker = new RemoteOpen();
    picker.init({}, cx);
    await cx.settle();
    assert.match(text(picker.render()), message);
    assert.deepEqual(picker.items(), []);
    picker.menuKey({ key: "enter" }, cx);
    assert.deepEqual(world.overlays, []);
    picker.menuKey({ key: "escape" }, cx);
    assert.equal(world.closed.at(-1), "o7");
  }
});

test("the Codex picker saves builds without launching them and opens a linked folder as its own gallery", async () => {
  host({ wc: "33", b64: png(320, 480).toString("base64") });
  Object.assign(_state, { owner: null, beat: 0, inbox: [] });
  const address = "studio/t7";
  world.terminals = [{ address, cwd: "/home" }];
  world.props = { view: "codex", target: { terminal: address }, overlay: "o7" };
  world.hc = async () => ({ code: 0, stdout: JSON.stringify({ foreground: { cwd: "/home/workspace" } }) });
  const base = world.exec;
  world.exec = async (cmd, args, opts) => {
    if (cmd === "/bin/test") return { code: 1 };
    if (cmd !== "/usr/bin/env") return base(cmd, args, opts);
    if (args[4] === "/home/workspace/project/docs/images") {
      return {code: 0, stdout: JSON.stringify(["activity.png", "map.png", "../bad.png", "run.sh"])};
    }
    return { code: 0, stdout: JSON.stringify([
      ["Instalador universal para macOS 14+", "project/dist/Demo.dmg"],
      ["Código fuente portable", "project/dist/Demo-source.zip"],
      ["Galería de capturas", "file:///home/workspace/project/docs/images", true],
      ["App", "file:///home/workspace/project/dist/Demo.app", true],
    ]) };
  };
  const cx = makeCx();
  const picker = new RemoteOpen();
  picker.init({}, cx);
  await cx.settle();
  assert.deepEqual(ran("/usr/bin/env")[0][1].slice(-3), ["t7", "/home/workspace", ""]);
  const items = picker.items();
  assert.deepEqual(items.map(item => item.hint), ["Save DMG", "Save ZIP", "Gallery"]);
  for (const item of items.slice(0, 2)) {
    assert.equal(item.job.machine, "studio");
    assert.equal(m.opensHere(item.job.path), false);
    await hostjs.openTarget(item.job, cx);
  }
  assert.deepEqual(ran("/bin/cp").map(([, args]) => args.at(-1)), ["/home/me/Downloads/Demo.dmg", "/home/me/Downloads/Demo-source.zip"]);
  assert.equal(ran("/usr/bin/open").length, 0);
  assert.equal(ran("/usr/bin/xattr").length, 2);
  picker.choose(2, cx);
  world.props = { ...world.overlays.at(-1).props, overlay: "o8" };
  assert.equal(world.props.directory, "/home/workspace/project/docs/images");
  const g = new RemoteOpen();
  g.init({}, cx);
  await cx.settle();
  assert.equal(ran("/usr/bin/env").at(-1)[2].on, "studio");
  assert.deepEqual(g.tiles.map(t => t.name), ["activity.png", "map.png"]);
  assert.ok(g.tiles.every(t => t.state === "ready"));
  assert.ok(!world.hcs.some(args => args[0] === "read"));
  g.openTile(1, cx);
  await cx.settle();
  assert.equal(world.overlays.at(-1).props.path, "/home/workspace/project/docs/images/map.png");
  assert.equal(world.overlays.at(-1).props.directory, world.props.directory);
});

test("the Finder button and ⌘R select local originals or the actual remote viewer copy, never opening the file", async () => {
  for (const view of ["image", "markdown"]) {
    for (const machine of [null, "studio"]) {
      host();
      const cx = makeCx();
      const name = view === "image" ? "My shot (2).png" : "notes.md";
      const path = "/private/tmp/demo/" + name;
      const local = "/home/me/.config/herdr-app/data/remote-open/cache/q-d4-" + name;
      world.props = { view, path, local, machine, name, file: "cached.png", text: "# Demo", overlay: "o4" };
      const viewer = new RemoteOpen();
      viewer.init({}, cx);
      const tree = viewer.render();
      const button = byId(tree, "ro-finder");
      assert.equal(button.tip, (machine ? "Show local copy in Finder" : "Show in Finder") + " (⌘R)");
      button.handlers.on_click({}, cx);
      await cx.settle();
      tree.handlers.on_key_down({ key: "r", keystroke: "cmd-r" }, cx);
      await cx.settle();
      const expected = ["-R", machine ? local : path];
      assert.deepEqual(ran("/usr/bin/open").map(([, args]) => args), [expected, expected]);
      assert.equal(world.execs.length, 2, "no file transfer or shell");
      assert.deepEqual(world.closed, []);
      assert.deepEqual(world.notes, []);
    }
  }
});

test("Shift+right-click offers Finder beside a viewed image and opens a visible HTML file in a browser", async () => {
  host();
  Object.assign(_state, { owner: null, beat: 0, inbox: [] });
  const image = "/private/tmp/slide-library/anim/motion1.png";
  const page = "/private/tmp/slide-library/deck 1/index.html";
  world.screen = '8 tool calls · Viewed image ' + image + '\n"' + page + '"';
  world.present = new Set([image, page]);
  world.panes = [{ pane: "p5", terminal: "t5" }];
  world.terminals = [{ address: "t5", cwd: "/tmp" }];
  world.props = { tab: "pane", target: { pane: "p5", terminal: "t5" }, overlay: "o1" };
  const cx = makeCx();
  const menu = new RemoteOpen();
  menu.init({}, cx);
  await cx.settle();
  assert.deepEqual(menu.items().slice(0, 3).map(i => i.label), ["Open index.html", "Open motion1.png", "All images…"]);
  assert.equal(menu.items()[2].hint, "1", "HTML stays out of the gallery");
  const tree = menu.render();
  assert.equal(byId(tree, "mi-finder-2"), null);
  let stopped = 0;
  cx.stop_propagation = () => { stopped++; };
  byId(tree, "mi-finder-1").handlers.on_click({}, cx);
  await cx.settle();
  assert.equal(stopped, 1, "the folder click must not open the preview");
  assert.deepEqual(ran("/usr/bin/open")[0][1], ["-R", image]);
  assert.deepEqual(world.closed, ["o1"]);
  assert.equal(world.overlays.length, 0);
  menu.choose(0, cx);
  await cx.settle();
  assert.deepEqual(ran("/usr/bin/open")[1][1], ["-b", "com.apple.Safari", page]);
  assert.equal(ran("/bin/cp").length, 0, "relative assets stay beside the original HTML");
});

test("a local HTML click uses the system web browser and passes the original path as one argument", async () => {
  host();
  const browser = "/Applications/Test Browser.app";
  const base = world.exec;
  world.exec = async (cmd, args, opts) => cmd === "/usr/bin/osascript" ? { code: 0, stdout: browser + "\n" } : base(cmd, args, opts);
  const here = { terminal: "t4", machine: null, cwd: "/app" };
  for (const link of [page("file:///tmp/My%20Page.htm"), { kind: "file", raw: "./build/index.html", path: null }]) {
    assert.equal(await handleLink(click(link, here)), "handled");
  }
  assert.deepEqual(ran("/usr/bin/open").map(([, args]) => args), [
    ["-a", browser, "/tmp/My Page.htm"], ["-a", browser, "/app/build/index.html"],
  ]);
  assert.equal(ran("/bin/sh").length, 0);
  assert.equal(localStorage.getItem(m.CLICKS), null);
  assert.deepEqual(world.notes, []);
});

test("the local Codex picker reveals a linked folder or any file without invoking its primary action", async () => {
  host();
  world.terminals = [{ address: "t5", foreground: { cwd: "/app" } }];
  world.props = { view: "codex", target: { terminal: "t5" }, overlay: "o2" };
  const base = world.exec;
  world.exec = async (cmd, args, opts) => cmd !== "/usr/bin/env" ? base(cmd, args, opts) : {
    code: 0, stdout: JSON.stringify([
      ["Demo", "examples/index.html"], ["Slides", "Slides%201.pptx"], ["Folder", "file:///tmp/day%201", true],
      ["Build", "a.zip"], ["Source", "src/main.ts:7"], ["Script", "/tmp/script.command"],
      ["Website", "https://example.com/"], ["Other host", "file://untrusted/test.html"],
    ]),
  };
  const cx = makeCx();
  const picker = new RemoteOpen();
  picker.init({}, cx);
  await cx.settle();
  assert.deepEqual(picker.items().map(it => it.hint), ["Open in browser", "Finder", "Gallery", "Save ZIP", "Finder", "Finder"]);
  const tree = picker.render();
  for (const i of [0, 1, 2, 3]) {
    byId(tree, "mi-finder-" + i).handlers.on_click({}, cx);
    await cx.settle();
  }
  picker.at = 4;
  picker.menuKey({ key: "r", keystroke: "cmd-r" }, cx);
  await cx.settle();
  picker.choose(5, cx);
  await cx.settle();
  assert.deepEqual(ran("/usr/bin/open").map(([, args]) => args), [
    ["-R", "/app/examples/index.html"], ["-R", "/app/Slides 1.pptx"], ["-b", "com.apple.finder", "/tmp/day 1"],
    ["-R", "/app/a.zip"], ["-R", "/app/src/main.ts"], ["-R", "/tmp/script.command"],
  ]);
  assert.equal(world.overlays.length, 0);
  assert.equal(ran("/bin/cp").length, 0);
  assert.equal(ran("/usr/bin/osascript").length, 0);
});

test("a remote gallery folder button fetches and selects the full copy rather than its thumbnail", async () => {
  const full = png(800, 640);
  host({ wc: String(full.length), b64: full.toString("base64") });
  world.screen = "/tmp/motion1.png";
  world.present = new Set([world.screen]);
  const { g, cx } = await gallery("studio/t5");
  const tree = g.render();
  const button = byId(tree, "gt-finder-0");
  assert.equal(button.tip, "Show local copy in Finder");
  button.handlers.on_click({}, cx);
  await cx.settle();
  const [, args, options] = ran("/usr/bin/open")[0];
  assert.equal(args[0], "-R");
  assert.match(args[1], /\/data\/remote-open\/cache\/.*-motion1\.png$/);
  assert.equal(options.on, undefined, "Finder always runs here");
  assert.deepEqual(Buffer.from(disk.get(args[1])), full);
  assert.ok(ran("/usr/bin/xattr").some(([, a]) => a.at(-1) === args[1]));
  assert.equal(world.overlays.length, 0);
  assert.deepEqual(world.closed, []);
});

test("remote Codex shows local copies, never the remote folder or an unsupported program", async () => {
  host({ wc: "3", b64: "YWJj" });
  world.terminals = [{ address: "studio/t5", foreground: { cwd: "/app" } }];
  world.props = { view: "codex", target: { terminal: "studio/t5" }, overlay: "o4" };
  const base = world.exec;
  world.exec = async (cmd, args, opts) => cmd !== "/usr/bin/env" ? base(cmd, args, opts) : {
    code: 0, stdout: JSON.stringify([["Deck", "deck.pptx"], ["Folder", "/tmp/foo", true], ["Ignore", "run.sh"]]),
  };
  const cx = makeCx();
  const picker = new RemoteOpen();
  picker.init({}, cx);
  await cx.settle();
  assert.deepEqual(picker.items().map(i => i.hint), ["Local copy", "Gallery"]);
  const tree = picker.render();
  assert.equal(byId(tree, "mi-finder-1"), null, "never offer a remote directory as a local path");
  assert.match(byId(tree, "mi-finder-0").tip, /local copy/);
  picker.choose(0, cx);
  await cx.settle();
  assert.equal(ran("/bin/sh")[0][2].on, "studio");
  const [, args] = ran("/usr/bin/open")[0];
  assert.equal(args[0], "-R");
  assert.match(args[1], /\/cache\/.*-deck\.pptx$/);
  await assert.rejects(() => hostjs.revealInFinder({ machine: "studio", path: "/app/run.sh" }), /No local copy/);
  await assert.rejects(() => hostjs.revealInFinder({ path: "-a" }), /No file/);
  assert.equal(ran("/usr/bin/open").length, 1);
});

test("Finder errors leave the menu ready to retry and a closed menu discards late transfers", async () => {
  host();
  world.props = { tab: "pane", target: { terminal: "t2" }, overlay: "o2" };
  const cx = makeCx();
  const menu = new RemoteOpen();
  menu.role = "menu";
  world.exec = async () => ({ code: 1 });
  menu.reveal({ path: "/tmp/missing.png" }, cx);
  await cx.settle();
  assert.equal(world.notes.at(-1).title, "Couldn't show in Finder");
  assert.deepEqual(world.closed, []);
  assert.equal(menu.busy, null);
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  world.exec = async (cmd, args) => args[1].includes("wc -c") ? promise : { code: 0, stdout: "YWJj" };
  menu.reveal({ machine: "studio", path: "/tmp/motion1.png" }, cx);
  await Promise.resolve();
  menu.close();
  resolve({ code: 0, stdout: "3" });
  await cx.settle();
  assert.equal(ran("/usr/bin/open").length, 1);
});

test("HTML links in Markdown resolve beside the source document, with a browser fallback", async () => {
  for (const machine of [null, "studio"]) {
    host({ wc: "3", b64: "YWJj" });
    world.props = { view: "markdown", machine, path: "/app/docs/notes.md", local: "/cache/notes.md", overlay: "o1" };
    const base = world.exec;
    world.exec = async (cmd, args, opts) => {
      if (cmd === "/usr/bin/osascript") return { code: 0, stdout: "/Applications/Preferred.app" };
      if (cmd === "/usr/bin/open" && args[0] === "-a") return { code: 1 };
      return base(cmd, args, opts);
    };
    const cx = makeCx();
    const viewer = new RemoteOpen();
    viewer.init({}, cx);
    const actions = viewer.viewerActs();
    for (const url of ["#section", "run.command", "file://elsewhere/test.html", "javascript:test.html", "//other/demo.html"]) actions.link(url, cx);
    await cx.settle();
    assert.deepEqual(world.execs, []);
    actions.link("../My%20demo/index.html", cx);
    await cx.settle();
    const original = "/app/My demo/index.html";
    const opens = ran("/usr/bin/open").map(([, args]) => args);
    assert.deepEqual(opens[0].slice(0, 2), ["-a", "/Applications/Preferred.app"]);
    assert.deepEqual(opens[1], ["-b", "com.apple.Safari", opens[0][2]]);
    if (machine) {
      const check = ran("/bin/sh")[0];
      assert.equal(check[1].at(-1), original);
      assert.equal(check[2].on, machine);
      assert.match(opens[0][2], /\/cache\/.*-index\.html$/);
      assert.ok(ran("/bin/sh").some(([, args]) => args[1].includes('sandbox="allow-scripts"') && args.at(-1) === opens[0][2]));
    } else {
      assert.equal(opens[0][2], original);
      assert.equal(ran("/bin/sh").length, 0);
    }
    assert.deepEqual(world.notes, []);
  }
});

test("a local gallery opens its real folder and a tile reveals the file that was drawn", async () => {
  host();
  const directory = "/tmp/my photos";
  world.props = { view: "gallery", directory, terminal: "t5", overlay: "o7" };
  const base = world.exec;
  world.exec = async (cmd, args, opts) => cmd === "/usr/bin/env" ? { code: 0, stdout: '["a.png","b.png"]' } : base(cmd, args, opts);
  const cx = makeCx();
  const gallery = new RemoteOpen();
  gallery.init({}, cx);
  await cx.settle();
  const tree = gallery.render();
  assert.equal(byId(tree, "ro-finder").tip, "Open folder in Finder (⌘R)");
  tree.handlers.on_key_down({ key: "r", keystroke: "cmd-r" }, cx);
  await cx.settle();
  gallery.tiles.reverse();
  byId(tree, "gt-finder-1").handlers.on_click({}, cx);
  await cx.settle();
  assert.deepEqual(ran("/usr/bin/open").map(([, args]) => args), [
    ["-b", "com.apple.finder", directory], ["-R", directory + "/b.png"],
  ]);
  assert.equal(ran("/usr/bin/env").length, 1, "⌘R does not reload the gallery");
  assert.deepEqual(world.overlays, []);
});
