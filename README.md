# Window Memory

GNOME Shell extension (45+, Wayland) that remembers where your windows are and puts them back after the screen blanks/locks and wakes.

Fixes the annoying failure mode where GNOME re-enumerates monitors on DPMS wake and clamps every window onto one screen.

## How it works

- Tracks normal windows' geometry continuously, but only trusts positions while the layout is quiet.
- Distinguish single-window moves (you dragged it — learned) from mass moves (Mutter re-laying-out — reverted).
- On wake, restores windows to their pre-blank positions, relative to the monitor they were on (matched by monitor geometry, so a monitor-order swap still works).

## Install

```sh
mkdir -p ~/.local/share/gnome-shell/extensions/windowmemory@nicklasl
cp extension.js metadata.json ~/.local/share/gnome-shell/extensions/windowmemory@nicklasl/
```

Then log out and back in. No settings UI (yet).

Uses `Main.screenShield` (`active-changed`) for blank/wake detection — requires a Shell with `session-modes: ["user", "unlock-dialog"]` so it stays loaded through the lock screen.
