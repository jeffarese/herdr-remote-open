// remote-open's part in ⌘-clicks (Ctrl-clicks off macOS) on links and paths in a terminal. Herdr
// calls handleLink for the ones mod.json's link_handlers match, in the layouts whose
// "link_handlers" name this mod. model.linkTarget says which of them are ours: in another
// machine's terminal, a page on its localhost, a sign-in that redirects there, or a file
// remote-open opens here. HTML files on this Mac go directly to the browser. Every other
// local click is passed on to Herdr's own opener.
//
// Herdr runs this without a view: no `cx`, so no timer and no `cx.open_url`. The watcher (main.js)
// has both and holds the forwards, so the click is left for it in localStorage, which Herdr
// shares between the two. In a layout without a watcher nobody takes it: after CLICK_WAIT this
// does it itself, with `open` and `sleep` run as programs.

import { exec, notify, openOverlay } from "herdr";
import * as m from "./model.js";
import * as host from "./host.js";

const STEP = 200;
const own = {
  open_url: async (url) => {
    const result = await exec("/usr/bin/open", [url], { timeout: 10_000 });
    if (result.code !== 0) throw new Error(m.issueText("web"));
  },
  sleep: (ms) => exec("/bin/sleep", [String(ms / 1000)], { timeout: ms + 5000 }).catch(() => null),
};

// True once the watcher has the click.
async function handOver(target) {
  const id = host.queueClick(target);
  if (!id) return false;
  for (let waited = 0; waited < m.CLICK_WAIT; waited += STEP) {
    await own.sleep(STEP);
    if (!host.clickWaiting(id)) return true;
  }
  // Taken back, unless the watcher took it this very moment.
  return !host.dropClick(id);
}

export async function handleLink(click) {
  let target = null;
  try {
    target = m.linkClick(click);
  } catch {
    target = null;
  }
  if (!target) return "pass";
  let issue;
  try {
    if (target.machine && await handOver(target)) return "handled";
    if (target.kind === "web") await host.loadForwards(true);
    issue = await host.openTarget(target, own);
  } catch (e) {
    issue = m.issueCode(target, e);
    notify({ title: `Couldn't open ${host.targetName(target)}`, body: host.message(e), level: "error" });
  }
  // No watcher took this job and there is no cx here. A transient view owns
  // the dismissal timer. Never persist an error or hand it the original URL.
  if (issue) {
    try {
      openOverlay({ mod: host.MOD, kind: "popup", width: 460, height: 56, props: { view: "issue", issue } });
    } catch { /* Older hosts can still show the notification. */ }
  }
  return "handled";
}
