// remote-open: links and files that programs on other machines open come up on this Mac.
//
// A program in a terminal on another machine opens a page or a file through `herdr-open` (its
// BROWSER, and its xdg-open on Linux), which puts a request on its terminal as a label. Every
// Herdr window sees the label; the one the person used last takes it, says so with another
// label (model.js lists the keys), and opens it here: a page in the browser, with the port forwarded over ssh when it's
// on that machine's localhost or is a sign-in's callback; an image or a markdown file in a
// floating viewer; any other file in its Mac app. A ⌘-click on a link or a path in another
// machine's terminal asks the same of it, through link.js.
//
// The copies of the mod, told apart by their props:
//   (none)            the floating block: watches for requests and ⌘-clicks, shows forwarded
//                     ports (key command: gallery, for the focused terminal; "gallery:t7" for t7)
//   { tab: "pane" }   the terminal right-click menu (layout root "terminal_menu")
//   { view: "codex" } visible file links in a Codex reply
//   { view: "image" } the image viewer window (key commands: close, fit)
//   { view: "markdown" } the markdown viewer window (key command: close)
//   { view: "gallery" } every image the terminal printed, as tiles (key command: close-gallery)
//   { view: "forwards" }, or opened by mod.open: the list of forwarded ports

import { View, div } from "gpui-kit";
import { props, run, closeOverlay, openOverlay, terminals, panes, keys, notify, checking, nextCommand, focused, window as appWindow } from "herdr";
import * as m from "./model.js";
import * as host from "./host.js";
import * as views from "./views.js";

// Shared by every copy of this build. `owner`/`beat`: which floating copy is the watcher now
// (a timestamp that goes stale, never a promise, so a closed copy can't hold it). `seen`:
// request id → when it was first and last seen. `keys`: when each remote-open label was first
// seen, to sweep the ones left behind. `shown`: the image the viewer opened last, which the
// gallery steps on from.
const S = { owner: null, beat: 0, inbox: [], seen: new Map(), keys: new Map(), me: null, lastUse: 0, wasActive: false, shown: null };
export const _state = S; // for the tests
const WATCH_MS = 300;
const OWNER_MS = 2000;
const ISSUE_MS = 8000;

// A stalled transfer must not hold the other tiles hostage. The host can still
// finish cleaning up its files after a timeout, but its result is no longer used.
class TransferTimeout extends Error {}
async function withDeadline(cx, ms, work) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = cx.timer.after(ms, () => reject(new TransferTimeout("Transfer timed out")));
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    timer.cancel();
  }
}

const roleOf = (p) => {
  if (p?.view === "issue") return "issue";
  if (p?.view === "image") return "viewer";
  if (p?.view === "markdown") return "markdown";
  if (p?.view === "gallery") return "gallery";
  if (p?.view === "codex") return "codex";
  if (p?.view === "forwards") return "forwards";
  if (p?.tab === "pane") return "menu";
  if (p?.tab) return "other-menu";
  return p?.overlay ? "forwards" : "watcher";
};

// The key bound to a command, as the shipped menu shows it.
function shortcut(name, args) {
  const value = args && Object.values(args)[0];
  const k = keys().find((b) => b.section === "global" && (b.action === name || b.action === `${name}:${value}`));
  return k ? k.keys : "";
}

const fail = (title, e) => notify({ title, body: host.message(e), level: "error" });
const cwdOf = (term) => term?.foreground?.cwd ?? term?.cwd ?? null;

function showCodex(address, cwd) {
  openOverlay({ mod: host.MOD, kind: "dialog", width: 500, height: 370, props: { view: "codex", target: { terminal: address }, cwd } });
}

export default class RemoteOpen extends View {
  init(_props, cx) {
    this.role = roleOf(props());
    if (this.role === "watcher") return this.initWatcher(cx);
    this.handle = cx.focus_handle();
    this.handle.focus();
    if (this.role === "issue") {
      const overlay = props()?.overlay;
      if (!checking()) cx.timer.after(ISSUE_MS, () => closeOverlay(overlay));
      return;
    }
    if (this.role === "viewer" || this.role === "markdown") {
      this.fit = true;
      this.body = null;
      this.note = null;
      if (this.role === "viewer") S.shown = { machine: props()?.machine ?? null, path: props()?.path ?? null };
      // A key bound to "remote-open:close" (or `herdr-app do remote-open.close`) closes it.
      if (!checking())
        cx.spawn(async (cx) => {
          for (;;) {
            const c = await nextCommand();
            if (c === "close") closeOverlay(props()?.overlay);
            else if (c === "fit" && this.role === "viewer") {
              this.fit = !this.fit;
              cx.notify();
            }
          }
        });
    } else if (this.role === "codex") {
      this.at = 0;
      this.links = [];
      this.note = "Finding visible Codex links…";
      const { address, cwd, term } = this.menuTarget();
      this.heading = `Codex links · ${m.splitAddress(address).machine ?? "this Mac"}`;
      if (checking()) return;
      cx.spawn(async () => {
        for (;;) if ((await nextCommand()) === "close-codex") closeOverlay(props()?.overlay);
      });
      cx.spawn(async (cx) => {
        try {
          this.links = await host.codexLinks(address, cwd, term);
          this.note = this.links.length ? null : "No file links found. Scroll to the Codex reply and try again.";
        } catch (e) {
          this.note = host.message(e);
        }
        cx.notify();
      });
    } else if (this.role === "menu") {
      this.at = 0;
      this.files = [];
      this.count = 0;
      this.busy = null;
      const { address, cwd } = this.menuTarget();
      if (address && !checking())
        cx.spawn(async (cx) => {
          // All of them on the screen, for the gallery row's count; the newest few get rows.
          const found = await host.terminalFiles(address, cwd, m.GALLERY_MAX, 0, (ms) => cx.sleep(ms), { menu: true }).catch(() => []);
          this.files = found.slice(0, m.MENU_FILES);
          this.count = found.filter(m.isViewable).length;
          cx.notify();
        });
    } else if (this.role === "gallery") {
      this.initGallery(cx);
    } else if (this.role === "other-menu") {
      closeOverlay(props()?.overlay);
    } else if (this.role === "forwards") {
      // Checked again each time it opens: a forward that died since isn't listed, and each one
      // says whether it's in use.
      if (!checking()) cx.spawn(async (cx) => {
        await host.checkForwards();
        cx.notify();
      });
      cx.timer.every(10_000, (cx) => cx.notify());
    }
  }

  // -------------------------------------------------------------------------
  // The watcher

  initWatcher(cx) {
    this.token = Symbol("watcher");
    this.armed = false;
    this.shown = -1;
    this.minute = 0;
    this.swept = 0;
    this.checked = Date.now();
    if (checking()) return;
    cx.spawn(async (cx) => {
      const me = await host.myName();
      S.me ??= me;
      // Requests already there when this starts aren't new: a window that just opened doesn't
      // answer something another one was asked a while ago.
      this.scan(cx, false);
      this.armed = true;
      cx.notify();
    });
    // Not waited for: a copy that closes mid-load mustn't hold this one up.
    cx.spawn(async (cx) => {
      await host.loadForwards();
      cx.notify();
    });
    host.sweepCache().catch(() => {});
    cx.timer.every(WATCH_MS, (cx) => this.tick(cx));
    // Every copy gets each command: only the watcher on duty answers.
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (S.owner === this.token) this.command(c, cx);
      }
    });
  }

  // The floating chip remains visible even when the layout suppresses toasts.
  // Expire on the existing watch tick, so no old timer can clear a newer issue.
  showIssue(code, cx) {
    this.issue = code;
    this.issueUntil = Date.now() + ISSUE_MS;
    cx.notify();
  }

  async openJob(job, cx) {
    try {
      const issue = await host.openTarget(job, cx);
      if (issue) this.showIssue(issue, cx);
    } catch (e) {
      this.showIssue(m.issueCode(job, e), cx);
      fail(`Couldn't open ${host.targetName(job)}`, e);
    }
  }

  // The gallery and Codex picker use the focused terminal or the one shown in
  // its place. An explicit address after the command picks another terminal.
  command(c, cx) {
    const [name, address] = String(c).split(/:(.+)/);
    if (name !== "gallery" && name !== "codex") return;
    const f = focused();
    const target = address || f?.shown || f?.terminal;
    const term = target && terminals().find((t) => t.address === target);
    const pane = target && panes().find(p => p.terminal === target);
    if (!target || (address && !term && !pane)) {
      this.showIssue("terminal", cx);
      notify({ title: name === "codex" ? "No terminal for Codex links" : "No terminal for the gallery", body: address ? `There's no terminal ${address}.` : "Focus a terminal first.", level: "error", timeout: 4000 });
      return;
    }
    const cwd = cwdOf(term) ?? pane?.cwd ?? (!address ? f?.cwd : null);
    if (name === "codex") showCodex(target, cwd);
    else host.openGallery(target, cwd);
  }

  tick(cx) {
    this.redraw(cx);
    // Only a copy that is ready takes the watch, so one stuck starting can't hold it.
    if (!this.armed) return;
    const now = Date.now();
    if (S.owner !== this.token && now - S.beat < OWNER_MS) return;
    S.owner = this.token;
    S.beat = now;
    const active = appWindow()?.active === true;
    // Leaving Herdr for another app is the last moment the person used this window.
    if (S.wasActive && !active) S.lastUse = now;
    S.wasActive = active;
    this.scan(cx, true);
    // What the menu and link.js (⌘-clicks) left for this copy to do.
    S.inbox.push(...host.takeClicks());
    while (S.inbox.length) {
      const job = S.inbox.shift();
      if (now - job.at < 15_000) cx.spawn((cx) => this.openJob(job, cx));
    }
    if (now - this.swept > 5000) {
      this.swept = now;
      this.sweepLabels(cx);
    }
    if (now - this.checked > m.CHECK_MS) {
      this.checked = now;
      cx.spawn(() => host.checkForwards().catch(() => {}));
    }
  }

  // Every copy draws its chip again when the forwards change, the one on duty or not.
  redraw(cx) {
    if (this.issue && Date.now() >= this.issueUntil) {
      this.issue = null;
      cx.notify();
    }
    const minute = Math.floor(Date.now() / 30_000);
    if (host.expire() || host.forwardsVersion() !== this.shown || (minute !== this.minute && host.forwards().some((r) => r.until))) {
      this.shown = host.forwardsVersion();
      this.minute = minute;
      cx.notify();
    }
  }

  // New requests are taken; one stays seen for as long as its label is there, so a request left
  // behind is never answered late.
  scan(cx, act) {
    const now = Date.now();
    for (const t of terminals()) {
      for (const req of m.requestsIn(t.labels)) {
        const seen = S.seen.get(req.id);
        S.seen.set(req.id, { first: seen?.first ?? now, last: now });
        if (!seen && act) cx.spawn((cx) => this.take(t.address, req, now, cx));
      }
    }
    for (const [id, at] of S.seen) if (now - at.last > 600_000) S.seen.delete(id);
  }

  // remote-open labels still there long after herdr-open stopped waiting were left behind (one
  // that was killed, a Mac that slept mid-answer): take them off.
  sweepLabels(cx) {
    const now = Date.now();
    const live = new Set();
    for (const t of terminals()) {
      const stale = [];
      for (const key of Object.keys(t.labels ?? {})) {
        if (!key.startsWith(m.PREFIX)) continue;
        const k = `${t.address} ${key}`;
        live.add(k);
        if (!S.keys.has(k)) S.keys.set(k, now);
        else if (now - S.keys.get(k) > m.STALE_MS) stale.push(`${key}=`);
      }
      if (stale.length) cx.spawn(() => host.setLabels(t.address, stale));
    }
    for (const k of S.keys.keys()) if (!live.has(k)) S.keys.delete(k);
  }

  // When someone last used Herdr on this Mac: now minus the Mac's idle time while Herdr is the
  // app in front, else the moment they left it.
  async lastUse() {
    if (appWindow()?.active) S.lastUse = Math.max(S.lastUse, Date.now() - (await host.idleMs()));
    return S.lastUse;
  }

  // Every Mac showing the terminal bids when someone last used Herdr there; the latest wins and
  // acks. Two Macs can ack at the same moment: the label keeps the last write, so each reads it
  // back and only the one named there opens it. herdr-open writes "-" there when it gives up.
  async take(address, req, seenAt, cx) {
    const target = m.classify(req.arg, req.cwd);
    // Not for us (another scheme, a kind of file that could run something): its machine opens it.
    if (!target || (target.kind === "file" && !m.opensHere(target.path))) return;
    const me = S.me;
    if (!me) return;
    const use = await this.lastUse();
    // In use right now: a short wait, enough for another Mac in use to bid as well.
    const inUse = appWindow()?.active === true && Date.now() - use < 30_000;
    const bid = m.bidKey(req.id, me);
    if (!(await host.setLabels(address, [`${bid}=${use}`]))) return;
    let won = false;
    try {
      await cx.sleep(inUse ? 150 : 800);
      let labels = await host.labelsNow(address);
      if (!labels?.[m.reqKey(req.id)] || m.ackOf(labels, req.id)) return; // gone, or taken
      if (m.winner(m.bidsFor(labels, req.id)) !== me) return;
      if (Date.now() - seenAt > m.TAKE_WITHIN) return; // herdr-open is about to give up
      if (!(await host.setLabels(address, [`${m.ackKey(req.id)}=${me}`]))) return;
      await cx.sleep(300);
      labels = await host.labelsNow(address);
      won = m.ackOf(labels, req.id) === me;
    } finally {
      host.setLabels(address, [`${bid}=`]);
    }
    if (!won) return;
    cx.spawn(async (cx) => {
      await cx.sleep(5000);
      await host.setLabels(address, [`${m.ackKey(req.id)}=`]);
    });
    const { machine } = m.splitAddress(address);
    try {
      if (target.kind === "web") {
        const issue = await host.openWeb(machine, target.url, cx);
        if (issue) this.showIssue(issue, cx);
      } else await host.openFile(machine, target.path, { terminal: address, cwd: req.cwd ?? null });
    } catch (e) {
      this.showIssue(m.issueCode(target, e), cx);
      fail(target.kind === "web" ? "Couldn't open the link" : `Couldn't open ${m.baseName(target.path)}`, e);
    }
  }

  // -------------------------------------------------------------------------
  // The menu

  menuTarget() {
    const tg = props()?.target ?? {};
    const pane = tg.pane ? panes().find(p => p.pane === tg.pane) : null;
    const address = tg.terminal || pane?.terminal || null;
    const term = address ? terminals().find(t => t.address === address) ?? null : null;
    const cwd = props()?.cwd ?? cwdOf(term) ?? (pane?.terminal === address ? pane.cwd : panes().find(p => p.terminal === address)?.cwd) ?? null;
    return { tg, term, address, cwd };
  }

  term() {
    return this.menuTarget().term;
  }

  items() {
    const { tg, term, address, cwd } = this.menuTarget();
    const { machine } = m.splitAddress(address ?? "");
    const shortPath = path => cwd && path.startsWith(cwd + "/") ? path.slice(cwd.length + 1) : path;
    const fileItem = (path, caption) => {
      const action = caption ? m.codexAction(path) : m.artifactAction(path);
      const finderOnly = !action && !m.opensHere(path);
      const file = action === "download" ? "download" : m.isImage(path) ? "image" : m.isMarkdown(path) ? "markdown" : "external";
      let hint = caption ? path.split(".").pop().toUpperCase() : "";
      if (finderOnly) hint = machine ? "Local copy" : "Finder";
      else if (action === "preview") hint = !caption ? "Browser" : machine ? "Preview HTML" : "Open in browser";
      else if (action === "download") hint = `Save ${hint}`;
      else if (action === "source") hint = "View source";
      return {
        label: caption || `${finderOnly ? "Show" : "Open"} ${m.baseName(path)}`,
        detail: caption ? shortPath(path) : null,
        tip: machine ? `${machine}: ${path}` : path,
        file, hint, busy: this.busy === path,
        finder: { machine, path },
        job: finderOnly ? null : { kind: "file", machine, path, terminal: address, cwd, ...(caption ? { codex: true } : {}) },
      };
    };
    if (this.role === "codex") {
      return this.links.map(({ label, path, directory }) => {
        if (!directory) return fileItem(path, label);
        return { label, detail: shortPath(path), tip: path, hint: "Gallery", file: "gallery", gallery: true, directory: path,
          finder: machine ? null : { path, directory: true } };
      });
    }
    const parent = term?.parent && terminals().find((t) => t.address === term.parent);
    const toProgram = term?.labels?.["herdr.right-click"] === "program";
    // A terminal shown outside a tab (a layout block, a window) has no pane to split or close.
    const inTab = panes().some((pane) => pane.pane === tg.pane);
    const files = this.files.map(path => fileItem(path));
    if (term?.program?.key === "codex" || term?.report?.app === "codex" || panes().some(p => p.terminal === address && p.app === "codex")) {
      files.unshift({ label: "Codex links…", file: "external", codex: true, tip: "Open links and sidebar tabs in the browser or show files in Finder" });
    }
    // Every image it printed, scrolled away ones too: the screen's count, as far as it knows yet.
    if (address) files.push({ label: "All images…", tip: "Every image and markdown file this terminal printed", file: "gallery", gallery: true, hint: this.count ? String(this.count) : "" });
    const pane = [
      ...(inTab
        ? [
            { label: "Split right", icon: "panel-right", cmd: "pane.split", args: { direction: "right", pane: tg.pane } },
            { label: "Split down", icon: "panel-right", cmd: "pane.split", args: { direction: "down", pane: tg.pane } },
            { label: "Zoom", icon: "square", cmd: "pane.zoom", args: { pane: tg.pane } },
          ]
        : []),
      ...(term
        ? [
            toProgram
              ? { label: "Use Herdr right-click menu", icon: "terminal", cmd: "terminal.right_click", args: { terminal: term.address, to: "menu" } }
              : { label: "Send right-clicks to pane", icon: "terminal", cmd: "terminal.right_click", args: { terminal: term.address, to: "program" } },
          ]
        : []),
      ...(parent ? [{ label: `Send back to ${parent.name || parent.address}`, icon: "terminal", cmd: "terminal.park", args: { terminal: term.address } }] : []),
      ...(inTab ? [{ label: "Close pane", icon: "x", cmd: "pane.close", args: { pane: tg.pane }, sep: true }] : []),
    ];
    if (files.length && pane.length) pane[0] = { ...pane[0], sep: true };
    return [...files, ...pane].map((it) => ({ ...it, hint: it.cmd ? shortcut(it.cmd, it.args) : (it.hint ?? "") }));
  }

  choose(i, cx) {
    const it = this.items()[i];
    if (!it || this.busy) return;
    const overlay = props()?.overlay;
    if (it.gallery || it.codex) {
      const { address, cwd } = this.menuTarget();
      closeOverlay(overlay);
      if (address) {
        if (it.codex) showCodex(address, cwd);
        else host.openGallery(address, cwd, it.directory);
      }
      return;
    }
    if (it.job) {
      // The watcher does it, so closing this menu doesn't drop the copy halfway.
      if (Date.now() - S.beat < OWNER_MS) {
        S.inbox.push({ ...it.job, at: Date.now() });
        closeOverlay(overlay);
        return;
      }
      // No watcher in this layout: copy it from here, then close.
      this.busy = it.job.path;
      this.note = null;
      cx.notify();
      cx.spawn(async (cx) => {
        try {
          await host.openTarget(it.job, cx);
          closeOverlay(overlay);
        } catch (e) {
          this.busy = null;
          this.note = m.issueText(m.issueCode(it.job, e));
          cx.notify();
        }
      });
      return;
    }
    if (it.finder) return this.reveal(it.finder, cx);
    closeOverlay(overlay);
    run(it.cmd, it.args);
  }

  menuKey(e, cx) {
    if (e.keystroke === "cmd-r" && !e.is_held) return this.reveal(this.items()[this.at]?.finder, cx);
    const n = this.items().length || 1;
    if (e.key === "down") this.at = (this.at + 1) % n;
    else if (e.key === "up") this.at = (this.at + n - 1) % n;
    else if (e.key === "enter") return this.choose(this.at, cx);
    else if (e.key === "escape") return closeOverlay(props()?.overlay);
    else return;
    cx.notify();
  }

  // Keep the initiating view alive until a remote copy has arrived. Never
  // hand a Finder request to the watcher or accept one from a terminal label.
  reveal(target, cx) {
    if (!target || this.busy) return;
    const menu = this.role === "menu" || this.role === "codex";
    const overlay = props()?.overlay;
    const gen = this.gen;
    this.busy = target.path;
    cx.notify();
    cx.spawn(async (cx) => {
      let expired = false;
      const current = () => !expired && gen === this.gen;
      try {
        await withDeadline(cx, 60_000, host.revealInFinder(target, current));
        if (current() && menu) closeOverlay(overlay);
      } catch (e) {
        if (current()) fail("Couldn't show in Finder", e);
      } finally {
        expired = true;
        if (gen === this.gen) {
          this.busy = null;
          cx.notify();
        }
      }
    });
  }

  // -------------------------------------------------------------------------
  // The gallery: what's on the screen shows at once, then what history adds (a read that takes
  // seconds for the terminal on screen, and adds nothing for a program on the alternate screen,
  // as Claude Code's fullscreen view is). Each image gets its tile's picture from sips, four at
  // a time. Closing the window drops whatever is still loading, which nobody is waiting for.

  initGallery(cx) {
    this.tiles = [];
    this.phase = "screen";
    this.busy = null;
    this.gen = 0;
    if (checking()) return;
    cx.spawn(async () => {
      for (;;) if ((await nextCommand()) === "close-gallery") closeOverlay(props()?.overlay);
    });
    this.loadGallery(cx);
  }

  loadGallery(cx) {
    const gen = ++this.gen;
    const p = props() ?? {};
    const cwd = cwdOf(terminals().find((t) => t.address === p.terminal)) ?? p.cwd ?? null;
    const previous = this.tiles.filter(t => t.state === "ready");
    this.tiles = [];
    this.phase = "screen";
    this.previews = { queue: [], active: 0, lastDraw: 0 };
    this.problem = null;
    this.openError = null;
    this.busy = null;
    if (!p.terminal) {
      this.phase = "done";
      this.problem = "Terminal unavailable";
      cx.notify();
      return;
    }
    cx.notify();
    cx.spawn(async (cx) => {
      const sleep = (ms) => cx.sleep(ms);
      const cancelled = () => gen !== this.gen;
      const progress = (paths) => {
        if (cancelled()) return;
        this.place(paths, gen, cx);
        cx.notify();
      };
      const scan = {
        cancelled, progress,
        problem: (reason) => { if (!cancelled()) this.problem = reason; },
      };
      try {
        if (p.directory) {
          const paths = await host.directoryFiles(p.terminal, p.directory, scan);
          if (!cancelled()) this.place(paths.reverse(), gen, cx);
          return;
        }
        const screen = await host.terminalFiles(p.terminal, cwd, m.GALLERY_MAX, 0, sleep, scan);
        if (cancelled()) return;
        this.phase = "history";
        progress(screen);
        const all = await host.terminalFiles(p.terminal, cwd, m.GALLERY_MAX, m.HISTORY_LINES, sleep, scan);
        if (cancelled()) return;
        this.place(all, gen, cx);
      } catch {
        scan.problem(p.directory ? "Folder unavailable" : "Scan interrupted");
      } finally {
        if (!cancelled()) {
          if (this.problem && !this.tiles.length && previous.length) {
            this.tiles = previous;
            this.problem += " · showing previous results";
          }
          this.phase = "done";
          cx.notify();
        }
      }
    });
  }

  // Tiles in the order the files were printed (`newestFirst` is terminalFiles' order). Ones
  // already there keep their pictures, and ones this read missed stay, at the end.
  place(newestFirst, gen, cx) {
    const have = new Map(this.tiles.map((t) => [t.path, t]));
    const fresh = [];
    const tiles = [...newestFirst].reverse().map((path) => {
      if (have.has(path)) return have.get(path);
      const kind = m.isMarkdown(path) ? "markdown" : "image";
      const tile = { path, name: m.baseName(path), kind, state: kind === "image" ? "wait" : "ready", thumb: null, w: 0, h: 0 };
      fresh.push(tile);
      return tile;
    });
    const included = new Set(tiles);
    for (const t of this.tiles) if (!included.has(t)) tiles.push(t);
    this.tiles = tiles;
    const previews = this.previews;
    previews.queue.push(...fresh.filter(t => t.kind === "image"));
    const { machine } = m.splitAddress(props()?.terminal ?? "");
    // Screen, history and partial batches share four workers per scan.
    while (previews.active < 4 && previews.active < previews.queue.length) {
      previews.active++;
      cx.spawn(async cx => {
        try {
          while (gen === this.gen && previews.queue.length) {
            const t = previews.queue.shift();
            try {
              const got = await withDeadline(cx, 30_000, host.thumbnail(machine, t.path));
              Object.assign(t, { thumb: got.rel, w: got.size?.w ?? 0, h: got.size?.h ?? 0, state: "ready" });
            } catch (e) {
              Object.assign(t, { state: "failed", why: host.message(e) });
              if (e instanceof TransferTimeout) {
                // Don't queue hundreds of requests behind a disconnected machine.
                for (const waiting of previews.queue.splice(0)) {
                  Object.assign(waiting, { state: "failed", why: "Preview paused after timeout" });
                }
              }
            }
            // One redraw repaints every tile. Coalesce bursts but always paint the last one.
            if (gen === this.gen && Date.now() - previews.lastDraw >= 80) {
              previews.lastDraw = Date.now();
              cx.notify();
            }
          }
        } finally {
          if (--previews.active === 0 && gen === this.gen) cx.notify();
        }
      });
    }
  }

  // An image opens in the viewer with the gallery's images to step through; markdown in its own.
  // The mouse's side buttons, over the gallery: the image before or after the one the viewer
  // shows, or the first (forward) or last (back) when it shows none of this terminal's.
  stepTile(d, cx) {
    const images = this.tiles.filter((t) => t.kind === "image");
    const { machine } = m.splitAddress(props()?.terminal ?? "");
    const cur = S.shown && S.shown.machine === machine ? images.findIndex((t) => t.path === S.shown.path) : -1;
    const next = cur < 0 ? (d > 0 ? images[0] : images.at(-1)) : images[cur + d];
    if (next) this.openTile(this.tiles.indexOf(next), cx);
  }

  openTile(i, cx) {
    const t = this.tiles[i];
    if (!t || this.busy) return;
    const p = props() ?? {};
    const { machine } = m.splitAddress(p.terminal ?? "");
    const cwd = cwdOf(terminals().find((x) => x.address === p.terminal)) ?? p.cwd ?? null;
    const images = this.tiles.filter((x) => x.kind === "image").map((x) => x.path);
    const extra = {
      ...(p.terminal ? { terminal: p.terminal, cwd } : {}),
      ...(p.directory ? { directory: p.directory } : {}),
      ...(t.kind === "image" ? { set: { paths: images, at: images.indexOf(t.path) } } : {}),
    };
    const gen = this.gen;
    let expired = false;
    const current = () => !expired && gen === this.gen;
    this.openError = null;
    this.busy = t.path;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await withDeadline(cx, 60_000, host.openFile(machine, t.path, extra, current));
      } catch (e) {
        if (current()) this.openError = host.message(e);
      } finally {
        expired = true;
        if (gen === this.gen) {
          this.busy = null;
          cx.notify();
        }
      }
    });
  }

  close() {
    this.gen = (this.gen ?? 0) + 1;
  }

  galleryUi() {
    const p = props() ?? {};
    const term = terminals().find((t) => t.address === p.terminal);
    const { machine } = m.splitAddress(p.terminal ?? "");
    const folder = !machine && p.directory ? { path: p.directory, directory: true } : null;
    const from = [p.directory ? m.baseName(p.directory) : term?.title || term?.name || p.terminal, machine].filter(Boolean).join(" · ");
    const count = m.galleryCount(this.tiles);
    const failed = this.tiles.filter(t => t.state === "failed").length;
    const pending = this.tiles.filter(t => t.state === "wait").length;
    const status =
      this.phase === "screen"
        ? `${from} · looking…`
        : this.phase === "history"
          ? `${from}${count ? ` · ${count}` : ""} · looking further back…`
          : `${from} · ${count || (this.problem ? "incomplete" : "none")}${pending ? ` · ${pending} previews left` : ""}`;
    return {
      tiles: this.tiles.map((t) => ({ ...t, busy: this.busy === t.path })),
      machine,
      folder,
      from: p.directory ?? p.terminal ?? "",
      status,
      problem: this.openError || this.problem || (failed
        ? `${failed} preview${failed === 1 ? "" : "s"} unavailable · Click a file to open it or press R to retry` : null),
      empty: this.phase !== "done" ? "" : this.problem
        ? "Check the connection and press R to retry."
        : p.directory ? "No images or Markdown files in this folder." : "This terminal hasn't printed the path of an image or markdown file that's still there.",
      handle: this.handle,
      barHeight: host.BAR,
      act: {
        // History can prepend rows between a render and a click.
        open: (path, cx) => this.openTile(this.tiles.findIndex(t => t.path === path), cx),
        reveal: (path, cx) => this.reveal({ machine, path }, cx),
        folder: (cx) => this.reveal(folder, cx),
        step: (d, cx) => this.stepTile(d, cx),
        reload: (cx) => this.loadGallery(cx),
        close: () => closeOverlay(p.overlay),
        key: (e, cx) => {
          if (e.key === "escape") closeOverlay(p.overlay);
          else if (e.keystroke === "cmd-r") {
            if (!e.is_held) this.reveal(folder, cx);
          } else if (e.key === "r") this.loadGallery(cx);
          else if (e.key === "left" || e.key === "right") this.stepTile(e.key === "left" ? -1 : 1, cx);
        },
      },
    };
  }

  // -------------------------------------------------------------------------
  // The viewer

  flash(note, cx) {
    this.note = note;
    cx.notify();
    cx.spawn(async (cx) => {
      await cx.sleep(2500);
      if (this.note === note) {
        this.note = null;
        cx.notify();
      }
    });
  }

  viewerActs() {
    const p = props() ?? {};
    return {
      size: (size, cx) => {
        this.body = size;
        cx.notify();
      },
      toggleFit: (cx) => {
        this.fit = !this.fit;
        cx.notify();
      },
      copy: (cx) =>
        cx.spawn(async (cx) => {
          this.flash((await host.copyImage(p.local)) ? "Copied to the clipboard" : "Couldn't copy the image", cx);
        }),
      save: (cx) =>
        cx.spawn(async (cx) => {
          try {
            this.flash(`Saved to Downloads as ${await host.saveToDownloads(p.local, p.name)}`, cx);
          } catch (e) {
            this.flash(host.message(e), cx);
          }
        }),
      copyText: (cx) => {
        cx.write_to_clipboard(p.text ?? "");
        this.flash("Copied the markdown", cx);
      },
      openApp: (cx) => cx.spawn(async (cx) => ((await host.openInApp(p.local)) ? null : this.flash("macOS couldn't open it", cx))),
      reveal: (cx) => this.reveal({ machine: p.machine, path: p.path, local: p.local }, cx),
      // The gallery's next or previous image, in this window's place.
      step: (d, cx) => {
        const set = p.set;
        const at = (set?.at ?? -1) + d;
        if (this.role !== "viewer" || this.stepping || !Array.isArray(set?.paths) || at < 0 || at >= set.paths.length) return;
        this.stepping = true;
        cx.spawn(async (cx) => {
          try {
            const extra = { ...(p.terminal ? { terminal: p.terminal, cwd: p.cwd ?? null } : {}), ...(p.directory ? { directory: p.directory } : {}), set: { ...set, at } };
            await host.openFile(p.machine ?? null, set.paths[at], extra);
          } catch (e) {
            this.flash(host.message(e), cx);
          } finally {
            this.stepping = false;
          }
        });
      },
      gallery: () => {
        if (!p.terminal) return;
        const cwd = cwdOf(terminals().find((t) => t.address === p.terminal)) ?? p.cwd ?? null;
        host.openGallery(p.terminal, cwd, p.directory);
      },
      // Resolve an HTML link beside the original Markdown, on its own machine.
      link: (url, cx) => {
        if (/^https?:\/\//i.test(url ?? "")) return cx.open_url(url);
        if (!p.path?.startsWith("/")) return;
        const path = m.codexPath(url, p.path.slice(0, p.path.lastIndexOf("/")) || "/");
        if (m.isHtml(path)) cx.spawn(() => host.openTarget({ kind: "file", machine: p.machine, path }, cx)
          .catch(e => fail(`Couldn't open ${m.baseName(path)}`, e)));
      },
      close: () => closeOverlay(p.overlay),
      key: (e, cx) => {
        if (e.key === "escape") closeOverlay(p.overlay);
        else if (e.keystroke === "cmd-r" && !e.is_held) this.viewerActs().reveal(cx);
        else if (e.key === "left" || e.key === "right") this.viewerActs().step(e.key === "left" ? -1 : 1, cx);
        else if (this.role === "viewer" && (e.key === "space" || e.key === "f")) {
          this.fit = !this.fit;
          cx.notify();
        }
      },
    };
  }

  // -------------------------------------------------------------------------

  render() {
    if (this.role === "issue") return views.issue(m.issueText(props()?.issue), () => closeOverlay(props()?.overlay), this.handle);
    if (this.role === "watcher") return views.chip({
      forwards: host.forwards(),
      issue: this.issue ? m.issueText(this.issue) : null,
      act: {
        list: () => this.openList(),
        dismiss: cx => { this.issue = null; cx.notify(); },
      },
    });
    if (this.role === "viewer") return views.viewer({ props: props() ?? {}, fit: this.fit, body: this.body, note: this.note, handle: this.handle, barHeight: host.BAR, act: this.viewerActs() });
    if (this.role === "markdown") return views.markdownViewer({ props: props() ?? {}, note: this.note, handle: this.handle, barHeight: host.BAR, act: this.viewerActs() });
    if (this.role === "gallery") return views.gallery(this.galleryUi());
    if (this.role === "menu" || this.role === "codex") return views.menu({ items: this.items(), heading: this.heading, note: this.note, at: this.at, handle: this.handle, act: { choose: (i, cx) => this.choose(i, cx), reveal: (target, cx) => this.reveal(target, cx), key: (e, cx) => this.menuKey(e, cx) } });
    if (this.role === "forwards")
      return views.forwardsList({
        forwards: host.forwards().map((r) => ({ ...r, ...host.usage(r) })),
        now: Date.now(),
        handle: this.handle,
        act: {
          open: (r, cx) => cx.open_url(`http://localhost:${r.port}/`),
          stop: (r, cx) => cx.spawn(async (cx) => {
            await host.stopForward(r);
            cx.notify();
          }),
          stopAll: (cx) => cx.spawn(async (cx) => {
            await host.stopAll();
            closeOverlay(props()?.overlay);
            cx.notify();
          }),
          key: (e) => e.key === "escape" && closeOverlay(props()?.overlay),
        },
      });
    return div();
  }

  openList() {
    openOverlay({ mod: host.MOD, kind: "popup", width: 320, height: views.forwardsHeight(host.forwards().length), props: { view: "forwards" } });
  }
}
