// Fullscreen Codex draws file links itself. The terminal gets the caption, but no
// OSC 8 destination. Only on "Codex links…" look up the visible captions, on the
// machine running Codex. Keep the screen, replies and session index on that machine.
export const CODEX_LINKS = String.raw`
import json, os, re, shutil, sqlite3, subprocess, sys
from pathlib import Path
from urllib.parse import unquote, urlsplit

terminal, cwd, resume = sys.argv[1:]
home = Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex")
hc = shutil.which("hc") or str(Path.home() / ".local/bin/hc")
screen = subprocess.check_output([hc, "read", terminal], timeout=4).decode("utf-8", "replace")
# Don't splice the sidebar's source code into a wrapped caption. A tab with
# a close button is also visible evidence of a link, even after scrolling.
lines = screen.splitlines()
divider = re.compile(r"[│┃▏▕]")
tabs = []
for line in lines[:4]:
    sides = divider.split(line, 1)
    if len(sides) == 2 and "×" in sides[1]:
        tabs = [s.strip(" ‹›") for s in sides[1].split("×")[:-1] if s.strip(" ‹›")]
        break
transcript = "\n".join(divider.split(line, 1)[0] for line in lines) if tabs else screen
visible = " ".join(transcript.split())

# The index narrows this to recent interactive sessions in this exact folder.
# A resumed thread can be older than every other one in the folder.
def sessions():
    db = max(home.glob("state_[0-9]*.sqlite"), key=lambda f: f.stat().st_mtime)
    con = sqlite3.connect(db.resolve().as_uri() + "?mode=ro", uri=True, timeout=1)
    sql = "SELECT rollout_path FROM threads WHERE archived=0 AND cwd=? AND source IN ('cli','vscode')"
    args = [cwd]
    if resume:
        sql += " AND id=?"
        args.append(resume)
    root = (home / "sessions").resolve()
    for (name,) in con.execute(sql + " ORDER BY updated_at DESC LIMIT 12", args):
        path = Path(name).resolve()
        if root in path.parents and path.name.startswith("rollout-") and path.suffix == ".jsonl":
            yield path

# Only assistant replies (including progress), never prompts or tool output. A partial record
# at the start of the bounded read is discarded. Leave room for tool output
# added after the reply while the user is still reading it.
def answers(path):
    with path.open("rb") as f:
        size = f.seek(0, 2)
        limit = 4 * 1024 * 1024
        f.seek(max(0, size - limit))
        lines = f.read(limit).splitlines()
        if size > limit:
            lines = lines[1:]
    for line in reversed(lines):
        if b'"task_complete"' not in line and b'"final_answer"' not in line and b'"commentary"' not in line:
            continue
        try:
            row = json.loads(line)
        except (ValueError, UnicodeError):
            continue
        p = row.get("payload") or {}
        if row.get("type") == "event_msg" and p.get("type") == "task_complete":
            yield p.get("last_agent_message") or ""
        elif row.get("type") == "response_item" and p.get("role") == "assistant" and p.get("phase") in ("final_answer", "commentary"):
            yield "".join(c.get("text", "") for c in p.get("content", []) if c.get("type") == "output_text")

link = re.compile(r'\[([^\[\]\n]{1,200})\]\(\s*(?:<([^<>\n]{1,4096})>|([^\s()]+(?:\([^()\n]*\)[^\s()]*)*))\s*\)|:codex-file-citation\{path="([^"\n]{1,4096})"')
def matches(answer, opened):
    for m in link.finditer(answer):
        caption, quoted, bare, citation = m.groups()
        path = citation or quoted or bare
        label = " ".join((caption or os.path.basename(path)).strip("*").split())
        if not label or len(path) > 4096:
            continue
        if re.match(r"^[a-z][a-z0-9+.-]*:", path, re.I) and not path.lower().startswith("file://"):
            continue
        if label in visible and re.search(r"(?<!\w)" + re.escape(label) + r"(?!\w)", visible):
            yield label, path
        if tabs:
            name = os.path.basename(unquote(re.sub(r"#L\d+(?:-L?\d+)?$", "", path)))
            for tab in tabs:
                left, ellipsis, right = tab.partition("…")
                if tab == name or (ellipsis and left and right and len(name) >= len(tab)
                                   and name.startswith(left) and name.endswith(right)):
                    opened[path] = tab
                    break

# Open tabs can come from older replies in the same conversation. Collect
# them separately so two open PDFs can't hide the HTML in the latest reply.
def choices(session):
    opened = {}
    replies = {()}
    score = 0
    for answer in answers(session):
        found = tuple(dict.fromkeys(matches(answer, opened)))[:32]
        hits = len({label for label, _ in found})
        if hits > score:
            score, replies = hits, set()
        if found and hits == score:
            replies.add(found)
    for reply in replies:
        paths = {path for _, path in reply}
        extra = tuple((tab, path) for path, tab in opened.items() if path not in paths)
        yield (reply + extra)[:32]

# Never resolve a repeated caption by simply taking the newest session.
best = set()
score = 0
for path in sessions():
    try:
        for found in choices(path):
            hits = len({label for label, _ in found})
            if hits > score:
                score, best = hits, set()
            if found and hits == score:
                best.add(found)
    except OSError:
        continue
# The terminal can't distinguish a folder link from a file without an extension.
# Check just the matched destinations here. Only list a folder after a click.
def target(label, raw):
    try:
        name = raw
        if raw.lower().startswith("file://"):
            uri = urlsplit(raw)
            if uri.netloc.lower() not in ("", "localhost"):
                return label, raw
            name = uri.path
        name = unquote(name)
        if name.startswith("~/"):
            name = os.path.expanduser(name)
        path = os.path.normpath(os.path.join(cwd, name))
        if os.path.isdir(path):
            return label, Path(path).as_uri(), True
    except (OSError, ValueError):
        pass
    return label, raw

if len(best) == 1:
    print(json.dumps([target(*item) for item in best.pop()]))
else:
    print(json.dumps(None if best else []))
`;

// Only direct, non-hidden images and Markdown. Do not follow links out of the
// selected folder or walk a project tree to fill an image gallery.
export const CODEX_FOLDER = String.raw`
import json, os, sys
folder, limit, *extensions = sys.argv[1:]
names = []
with os.scandir(folder) as entries:
    for entry in entries:
        name = entry.name
        if name.startswith(".") or os.path.splitext(name)[1].lower()[1:] not in extensions:
            continue
        if entry.is_file(follow_symlinks=False):
            names.append(name)
            if len(names) > int(limit):
                break
print(json.dumps(sorted(names, key=str.casefold)))
`;
