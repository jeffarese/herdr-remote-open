# Changelog

## Unreleased

- **Show in Finder.** Click the folder button beside a terminal file, Codex link or
  gallery tile, or press ⌘R in a viewer or on a selected menu row. Finder selects the
  original local file. For a remote file, the button says **Show local copy in Finder**.
- **HTML in the browser.** ⌘-click an HTML path or choose it in **Codex links…**.
  Local pages keep their neighboring assets. Remote pages use a sandboxed preview.
  The picker also recognizes progress messages and visible Codex sidebar tabs.

- **Codex links.** Shift+right-click a Codex pane and choose **Codex links…** to see
  the paths behind file captions in the visible reply. The picker also opens from the
  command palette. It can save ZIPs and DMGs to Downloads and show a linked folder as
  a gallery. Inside `.codex-artifacts/`, you can also preview standalone HTML and read
  a launcher as text. Programs cannot request these actions.

- **Unused forwards stop.** A page's forward stops by itself once nothing has had a connection
  open through it for 5 minutes, with a toast saying so: close the tab, or the server on the other
  machine, and it goes. A dev server's page with live reload keeps it while the tab is open, and
  opening the link again brings it back. The list shows each one as in use, or how soon it stops.
  Before, a page's forward ran until you stopped it. Sign-ins keep their 10 minutes.
- **The chip follows the forwards.** Every 20 seconds the mod checks each forward and reads the
  records again, so one that ended leaves the chip: its ssh gone when the other machine slept or
  the network changed, or stopped by another copy of the mod. A stop made while the list was
  still checking the forwards is no longer undone by that check, and a chip in a window not on
  duty draws again too. Before, a forward could stay on the chip after it was stopped or had ended.
- **⌘-click.** In a pane on another machine, ⌘-clicking a `localhost` link or a sign-in link
  forwards its port and opens it here, and ⌘-clicking the path of an image, a markdown file, a
  PDF or a text file copies it over and shows it, as `herdr-open` would. Before, the localhost
  link opened this Mac's own localhost and the path did nothing. Clicks in this Mac's own
  terminals, ordinary links and other files stay Herdr's. Needs Herdr 0.1.17; `install.sh` adds
  `remote-open` to your layouts' `link_handlers`.
- The command palette has **Forwarded ports** and **Images in this terminal** (Herdr 0.1.18).
- The mouse's back and forward buttons step through the gallery's images, over the viewer or the
  gallery (Herdr 0.1.18).
- The list of forwarded ports checks each forward when it opens, so one that died isn't listed.
- **All images.** The right-click menu has an **All images…** row with how many images and
  markdown files the terminal's screen shows. It opens a window of tiles of every one, in the
  order printed, adding the ones further back in a shell's history. A tile opens the viewer, and
  ← → step through the rest. The key command `remote-open:gallery` opens it for the focused
  terminal. The tiles are small copies made with `sips`. The menu itself now lists four files.
- Markdown files open rendered in their own floating viewer, with selectable text, Copy (the
  source), Save to Downloads and Open in its app; web links open in the browser. The right-click
  menu lists `.md` and `.markdown` paths on the terminal's screen beside images. Before, a
  markdown file opened in its Mac app and the menu didn't offer it.
- The right-click menu's images come up at once: it reads only the terminal's screen. With its
  history, the read took 1 to 4 s for the terminal on screen, so the images showed late.
- The right-click menu finds unquoted paths with spaces, like a macOS screenshot's
  `…/Screenshot 2026-09-22 at 20.12.45.png`, and lists up to five images.
- The README opens with a demo of two machines' images coming up on this Mac, made by
  `npm run demo` (docs/demo) on a stage of pretend machines.

## 0.1.0 (2026-11-20)

First version.

- Pages a program opens on another machine open in this Mac's browser. A sign-in whose
  `redirect_uri` is on that machine's localhost gets its port forwarded for 10 minutes first; a
  localhost page gets it until stopped.
- Images open in a floating viewer with fit/1:1, Copy, Save to Downloads and Open in its app.
  PDFs and text files open in their Mac app. Nothing that can run is copied, and copies carry
  macOS's quarantine flag.
- The terminal right-click menu lists the last images a terminal printed, above Herdr's own pane
  items.
- A chip lists the forwards and stops them.
- With Herdr on two Macs, the one used last takes each request, and only that one opens it.
- Sign-ins are recognised by their redirect parameters; ports below 1024 are never forwarded.
- `herdr-open` and `scripts/machines.sh` set the other machines up through `hc`.
