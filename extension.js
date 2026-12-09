// Window Memory — remember window geometry when the screen blanks and
// restore it on wake, when monitors re-negotiate their modes and GNOME
// clamps/moves windows as a side effect.
//
// How it works:
//   1. Continuously track each normal window's frame rect
//      (position-changed / size-changed / window-created / unmanaged).
//   2. When the screensaver activates (screen blank / DPMS off), take a
//      deep snapshot of all tracked rects.
//   3. When the screen wakes (screensaver deactivates, or monitors-changed
//      shortly after a blank), wait for GNOME to re-layout, then move any
//      window that drifted back to its snapshot rect — provided the old
//      rect still fits inside some current work area.
//
// Skips: maximized, fullscreen and minimized windows; windows whose saved
// rect no longer fits any monitor.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const RESTORE_PASSES_MS = [1000, 2500, 5000, 8000, 12000, 16000]; // keep correcting for as long as the wake re-layout may still be settling
const TRACK_EPSILON = 2;         // px; ignore sub-pixel jitter when comparing rects
const DRIFT_EPSILON = 4;         // px; a window counts as "moved" beyond this
const MONITOR_CHANGE_WINDOW_US = 25 * 1000 * 1000; // monitors-changed counts as wake within 25s of a blank
const MIN_VISIBLE_FRACTION = 0.2; // saved rect must overlap some work area by at least this fraction to be restorable

function rectOf(win) {
    const r = win.get_frame_rect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
}

function rectsEqual(a, b, eps = TRACK_EPSILON) {
    return Math.abs(a.x - b.x) <= eps && Math.abs(a.y - b.y) <= eps &&
           Math.abs(a.width - b.width) <= eps && Math.abs(a.height - b.height) <= eps;
}

export default class WindowMemoryExtension {
    enable() {
        console.log('[window-memory] enabled (v6)');
        this._saved = new Map();      // Meta.Window -> rect (rolling, pre-blank state)
        this._snapshot = null;        // deep copy taken when the screen blanks
        this._blankedAtUs = 0;        // GLib.get_monotonic_time() at last blank
        this._restoreTimeouts = [];
        this._signals = [];

        // Track all normal windows, including existing ones.
        for (const win of global.display.list_all_windows())
            this._track(win);
        this._signals.push([global.display, global.display.connect('window-created', (_d, win) => this._track(win))]);

        // The screen blank/lock is owned by the Shell itself, so the D-Bus
        // signals it emits never reach in-process subscribers (a process does
        // not receive its own signals). Listen to the Shell's internal
        // ScreenShield object instead: 'active-changed' fires on both DPMS
        // blanks and lock/unlock, covering both paths. The org.gnome.ScreenSaver
        // service is a separate re-exporter, but we prefer the internal one.
        this._screenShield = Main.screenShield ?? null;
        if (this._screenShield) {
            this._screenShieldId = this._screenShield.connect('active-changed', () => {
                this._onBlank(this._screenShield.active);
            });
        } else {
            console.warn('[window-memory] Main.screenShield unavailable — wake/restore disabled');
        }

        // Monitors re-enumerating shortly after a blank is our other wake cue.
        console.log('[window-memory] subscriptions armed');
        this._monitorsChangedId = global.backend.get_monitor_manager().connect('monitors-changed', () => {
            const now = GLib.get_monotonic_time();
            if (this._blankedAtUs && now - this._blankedAtUs < MONITOR_CHANGE_WINDOW_US)
                this._scheduleRestore();
        });
    }

    disable() {
        for (const id of this._restoreTimeouts)
            GLib.source_remove(id);
        this._restoreTimeouts = [];
        for (const [obj, id] of this._signals) {
            try { obj.disconnect(id); } catch (e) { /* already gone */ }
        }
        this._signals = [];

        if (this._screenShield && this._screenShieldId) {
            try { this._screenShield.disconnect(this._screenShieldId); } catch (e) { /* gone */ }
            this._screenShieldId = null;
        }
        this._screenShield = null;
        if (this._monitorsChangedId) {
            global.backend.get_monitor_manager().disconnect(this._monitorsChangedId);
            this._monitorsChangedId = null;
        }
        for (const [win, entry] of this._saved)
            for (const id of entry.ids) {
                try { win.disconnect(id); } catch (e) { /* window disposed */ }
            }
        this._saved.clear();
        this._snapshot = null;
    }

    _track(win) {
        if (!this._isNormalWindow(win))
            return;
        if (this._saved.has(win))
            return;
        const entry = {
            rect: rectOf(win),
            ids: [],
        };
        const onChange = () => {
            if (this._frozen)
                return;
            try {
                entry.rect = rectOf(win);
            } catch (e) {
                // window died mid-signal; cleanup happens on unmanaged
            }
        };
        entry.ids.push(win.connect('position-changed', onChange));
        entry.ids.push(win.connect('size-changed', onChange));
        entry.ids.push(win.connect('unmanaged', () => {
            this._saved.delete(win);
        }));
        this._saved.set(win, entry);
    }

    _isNormalWindow(win) {
        return win.get_window_type() === Meta.WindowType.NORMAL;
    }

    _onBlank(blanked) {
        console.log(`[window-memory] _onBlank(${blanked})`);
        if (blanked) {
            // Screen blanked: (re)snapshot and freeze tracking. A repeated
            // blank just re-snapshots the pre-wake state.
            this._blankedAtUs = GLib.get_monotonic_time();
            this._frozen = true;
            this._snapshot = new Map();
            for (const [win, entry] of this._saved)
                this._snapshot.set(win, { ...entry.rect });
            console.log(`[window-memory] screen blanked — snapshot of ${this._snapshot.size} window(s)`);
            return;
        }
        // Woke up.
        if (this._blankedAtUs) {
            console.log('[window-memory] wake detected — scheduling restore passes');
            this._scheduleRestore();
        }
    }

    _scheduleRestore() {
        if (this._restoreTimeouts.length)
            return; // passes already armed
        for (const [i, delay] of RESTORE_PASSES_MS.entries()) {
            const last = i === RESTORE_PASSES_MS.length - 1;
            const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
                this._restoreTimeouts = this._restoreTimeouts.filter(t => t !== id);
                this._restore(last);
                return GLib.SOURCE_REMOVE;
            });
            this._restoreTimeouts.push(id);
        }
    }

    _restore(finalPass = false) {
        const snapshot = this._snapshot;
        if (!snapshot)
            return;

        const workspace = global.display.get_workspace_manager().get_active_workspace();
        const monitorCount = global.display.get_n_monitors();
        const workareas = [];
        for (let i = 0; i < monitorCount; i++)
            workareas.push(workspace.get_work_area_for_monitor(i));

        let restored = 0;
        for (const [win, rect] of snapshot) {
            try {
                const maximized = !!(win.maximized_horizontally || win.maximized_vertically || win.maximized);
                if (win.minimized || maximized || win.fullscreen)
                    continue;

                const cur = rectOf(win);
                const cls = (win.get_wm_class && win.get_wm_class()) || 'window';
                if (rectsEqual(cur, rect, DRIFT_EPSILON)) {
                    console.log(`[window-memory] ${cls}: ok (${cur.x},${cur.y} ${cur.width}x${cur.height})`);
                    continue;
                }

                // Only restore if the saved rect still makes sense: it must
                // overlap some current work area by at least MIN_VISIBLE_FRACTION.
                const savedArea = rect.width * rect.height;
                const fits = workareas.some(a => {
                    const x = Math.max(rect.x, a.x);
                    const y = Math.max(rect.y, a.y);
                    const w = Math.min(rect.x + rect.width, a.x + a.width) - x;
                    const h = Math.min(rect.y + rect.height, a.y + a.height) - y;
                    return w > 0 && h > 0 && (w * h) >= savedArea * MIN_VISIBLE_FRACTION;
                });
                if (!fits)
                    continue;

                console.log(`[window-memory] ${cls}: restore (${cur.x},${cur.y} ${cur.width}x${cur.height}) -> (${rect.x},${rect.y} ${rect.width}x${rect.height})`);
                win.move_resize_frame(false, rect.x, rect.y, rect.width, rect.height);
                restored++;
            } catch (e) {
                logError(e, 'window-memory: failed to restore window');
            }
        }
        if (restored > 0)
            console.log(`[window-memory] restored ${restored} window(s) after wake`);
        if (!finalPass)
            return; // more passes coming; keep frozen until the last one
        this._frozen = false;
        this._restoreTimeouts = [];
        // Keep _snapshot and _blankedAtUs so monitors-changed shortly after
        // the wake can re-trigger restore passes. Cleared on next blank.
        // Re-sync rolling rects to reality after the final pass.
        for (const [win, entry] of this._saved) {
            try {
                entry.rect = rectOf(win);
            } catch (e) { /* window gone */ }
        }
    }
}
