import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CODEX_FOLDER, CODEX_LINKS } from "../mods/remote-open/codex.js";

// Run the actual reader with a small Codex index, real JSONL and a fake hc.
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "codex-links-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "sessions"));
  writeFileSync(join(dir, "hc"), '#!/bin/sh\n[ "$1" = read ] && [ "$2" = t9 ] || exit 1\nprintf "%s" "$SCREEN"\n', { mode: 0o755 });
  const add = (id, reply, cwd = "/app", source = "cli", trailing = "", phase = "final_answer") => {
    const path = join(dir, "sessions", "rollout-" + id + ".jsonl");
    const rows = [
      { type: "response_item", payload: { role: "user", content: [{ type: "input_text", text: "[Mobile](/private.png)" }] } },
      { type: "response_item", payload: { role: "assistant", phase, content: [{ type: "output_text", text: reply }] } },
    ];
    if (phase === "final_answer") rows.push({ type: "event_msg", payload: { type: "task_complete", last_agent_message: reply } });
    writeFileSync(path, "x".repeat(540000) + "\n" + rows.map(row => JSON.stringify(row)).join("\n") + "\n" + trailing);
    execFileSync("python3", ["-I", "-c", `
import sqlite3,sys
con = sqlite3.connect("state_5.sqlite")
con.execute("create table if not exists threads (id,rollout_path,cwd,source,archived,updated_at)")
con.execute("insert into threads values (?,?,?,?,0,1)",sys.argv[1:])
con.commit()`, id, path, cwd, source], { cwd: dir });
  };
  const read = (screen, resume = "") => JSON.parse(execFileSync("python3", ["-I", "-c", CODEX_LINKS, "t9", "/app", resume],
    { env: { CODEX_HOME: dir, PATH: dir + ":" + process.env.PATH, SCREEN: screen } }));
  return { add, read, dir };
}

test("only file destinations behind visible Codex captions and citations leave the host", (t) => {
  const { add, read } = fixture(t);
  const answer = [
    "[Before and after](</app/.codex-artifacts/day 1/compare.png>) · [Mobile](./mobile.png)",
    "[Walkthrough](</app/.codex-artifacts/demo.html>) [Site](https://example.com/)",
    "[Package](.codex-artifacts/demo.zip) [Unseen](/tmp/other.png)",
    ':codex-file-citation{path="/app/.codex-artifacts/Slides.pdf" purpose="output"}',
  ].join("\n");
  add("main", answer, "/app", "vscode");
  add("elsewhere", answer.replace("mobile.png", "other.png"), "/app2");
  add("child", answer.replace("mobile.png", "child.png"), "/app", "subagent");
  assert.deepEqual(read("Before and\n  after · Mobile\nWalkthrough Site\nPackage\n.codex-artifacts/Slides.pdf"), [
    ["Before and after", "/app/.codex-artifacts/day 1/compare.png"], ["Mobile", "./mobile.png"],
    ["Walkthrough", "/app/.codex-artifacts/demo.html"], ["Package", ".codex-artifacts/demo.zip"],
    ["Slides.pdf", "/app/.codex-artifacts/Slides.pdf"],
  ]);
  assert.deepEqual(read("Nothing to see here"), []);
});

test("a visible link works during the turn, including a caption wrapped beside a sidebar", t => {
  const { add, read } = fixture(t);
  add("current", "[open the original walkthrough now](</tmp/deck 1/index.html>) [Hidden](/tmp/hidden.md)", "/app", "cli", "", "commentary");
  assert.deepEqual(read("                        │ notes.md ×\nYou can open the original │ 1 <html>\n   walkthrough now.       │ 2 ..."), [
    ["open the original walkthrough now", "/tmp/deck 1/index.html"],
  ]);
  assert.deepEqual(read("index.html in some tool output"), []);
});

test("open tabs from an older response do not mask the current HTML link", t => {
  const { add, read } = fixture(t);
  const update = JSON.stringify({ type: "response_item", payload: { role: "assistant", phase: "commentary",
    content: [{ type: "output_text", text: "[Try the demo](demo/index.html)" }] } });
  add("main", "[First](a.pdf) [Second](b.pdf)", "/app", "cli", update);
  assert.deepEqual(read("Try the demo │ a.pdf ×  b.pdf ×  index.html ×"), [
    ["Try the demo", "demo/index.html"], ["a.pdf", "a.pdf"], ["b.pdf", "b.pdf"],
  ]);
});

test("visible Codex sidebar tabs can recover an off-screen link by filename, without guessing between sessions", t => {
  const { add, read } = fixture(t);
  add("one", "[Demo](./motion/index.html) [Deck](./Sample-VP-Walkthrough.pptx) [Private](/tmp/offscreen.pdf)");
  const screen = "user prompt │ ‹  Sample-VP…rough.pptx ×   index.html   ×\n            │ 1 <!DOCTYPE html>";
  assert.deepEqual(read(screen), [["index.html", "./motion/index.html"], ["Sample-VP…rough.pptx", "./Sample-VP-Walkthrough.pptx"]]);
  add("two", "[Other](./other/index.html)");
  assert.equal(read("status │ index.html ×"), null);
});

test("two sessions with the same labels are ambiguous unless resuming an explicit thread", (t) => {
  const { add, read } = fixture(t);
  add("first", "[Mobile](/first.png)");
  add("second", "[Mobile](/second.png)");
  assert.equal(read("Mobile"), null);
  assert.deepEqual(read("Mobile", "first"), [["Mobile", "/first.png"]]);
});

test("Codex recognizes a build, a source ZIP and a screenshot directory outside .codex-artifacts", t => {
  const { dir, add, read } = fixture(t);
  const folder = join(dir, "images demo");
  mkdirSync(folder);
  const labels = ["Instalador universal para macOS 14+", "Código fuente portable", "Galería de capturas"];
  const paths = ["/app/dist/demo.dmg", "/app/dist/demo-source.zip", folder];
  // More than 512 KiB of subsequent tool output can arrive while a reply is still on screen.
  add("main", labels.map((label, i) => "- [" + label + "](<" + paths[i] + ">)").join("\n"), "/app", "vscode", "x".repeat(700000));
  assert.deepEqual(read(labels.join("\n• ")), [
    [labels[0], paths[0]], [labels[1], paths[1]], [labels[2], new URL("file://" + folder).href, true],
  ]);

  for (const name of ["overview.PNG", "Dark.png", "readme.md", ".hidden.png", "run.sh"]) writeFileSync(join(folder, name), "");
  mkdirSync(join(folder, "not-a-file.png"));
  symlinkSync(join(folder, "Dark.png"), join(folder, "alias.png"));
  const names = JSON.parse(execFileSync("python3", ["-I", "-c", CODEX_FOLDER, folder, "500", "png", "md"]));
  assert.deepEqual(names, ["Dark.png", "overview.PNG", "readme.md"]);
});
