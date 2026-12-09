// Window Memory — remember window geometry when the screen blanks and
// restore it on wake, when monitors re-negotiate their modes and GNOME
// clamps/moves windows as a side effect.
//
// How it works:
//   1. Continuously track each normal window's frame rect.
//   2. When the screen blanks (screen shield activates — DPMS or lock),
//      take a deep snapshot of all tracked rects.
//   3. On wake, and on every workareas/monitors change within 30s of the
//      blank, restore any window that drifted from its snapshot rect —
//      but only after the layout settles (debounced), never mid-shuffle,
//      and only for windows whose saved rect still fits a current work area.
//
// Skips: maximized, fullscreen and minimized windows; rects that no longer
// fit any monitor.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const TRACK_EPSILON = 2;          // px; ignore sub-pixel jitter when comparing rects
const DRIFT_EPSILON = 4;          // px; a window counts as "moved" beyond this
const WAKE_WINDOW_US = 45 * 1000 * 1000; // monitor/workarea changes within 45s of a blank can re-trigger restore
const SETTLE_MS = 2000;           // wait this long after the last layout change before restoring
const WAKE_PASS_MS = 1500;        // one pass shortly after wake even without layout events
const FINALIZE_S = 45;            // stop managing the wake this many seconds after wake
const MIN_VISIBLE_FRACTION = 0.2; // saved rect must overlap a work area by at least this fraction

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
        console.log('[window-memory] enabled (v8)');
        this._saved = new Map();      // Meta.Window -> { rect, ids: [] }
        this._snapshot = null;        // Map taken when the screen blanks
        this._blankedAtUs = 0;        // GLib.get_monotonic_time() at last blank
        this._frozen = false;
        this._signals = [];
        this._settleTimer = 0;
        this._finalizeTimer = 0;

        for (const win of global.display.list_all_windows())
            this._track(win);
        this._signals.push([global.display, global.display.connect('window-created', (_d, win) => this._track(win))]);

        // GNOME Shell owns blanking; Main.screenShield emits 'active-changed'
        // on both DPMS blanks and lock/unlock (verified in shell source).
        this._screenShield = Main.screenShield ?? null;
        if (this._screenShield) {
            this._screenShieldId = this._screenShield.connect('active-changed', () => {
                this._onBlank(this._screenShield.active);
            });
        } else {
            console.warn('[window-memory] Main.screenShield unavailable — blank/wake detection disabled');
        }

        // Layout changes are the actual moments GNOME moves our windows.
        this._signals.push([global.display, global.display.connect('workareas-changed', () => this._noteLayoutEvent())]);
        this._signals.push([global.backend.get_monitor_manager(), global.backend.get_monitor_manager().connect('monitors-changed', () => this._noteLayoutEvent())]);
    }

    disable() {
        for (const t of [this._settleTimer, this._finalizeTimer]) {
            if (t) {
                try { GLib.source_remove(t); } catch (e) { /* already gone */ }
            }
        }
        this._settleTimer = 0;
        this._finalizeTimer = 0;
        for (const [obj, id] of this._signals) {
            try { obj.disconnect(id); } catch (e) { /* already gone */ }
        }
        this._signals = [];

        if (this._screenShield && this._screenShieldId) {
            try { this._screenShield.disconnect(this._screenShieldId); } catch (e) { /* gone */ }
            this._screenShieldId = null;
        }
        this._screenShield = null;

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
        const entry = { rect: rectOf(win), ids: [] };
        const onChange = () => {
            if (this._frozen)
                return;
            try {
                entry.rect = rectOf(win);
            } catch (e) { /* window died mid-signal */ }
        };
        entry.ids.push(win.connect('position-changed', onChange));
        entry.ids.push(win.connect('size-changed', onChange));
        entry.ids.push(win.connect('unmanaged', () => this._saved.delete(win)));
        this._saved.set(win, entry);
    }

    _isNormalWindow(win) {
        return win.get_window_type() === Meta.WindowType.NORMAL;
    }

    _onBlank(blanked) {
        console.log(`[window-memory] _onBlank(${blanked})`);
        if (blanked) {
            this._blankedAtUs = GLib.get_monotonic_time();
            this._frozen = true;
            this._snapshot = new Map();
            for (const [win, entry] of this._saved)
                this._snapshot.set(win, { ...entry.rect });
            console.log(`[window-memory] snap ${win.get_wm_class?.() ?? '?'} id=${win.get_id?.()} ${entry.rect.x},${entry.rect.y} ${entry.rect.width}x${entry.rect.height}`);
            this._lastWakeRestore = 0;
            console.log(`[window-memory] screen blanked — snapshot of ${this._snapshot.size} window(s)`);
            // Hard stop 40s from now in case the wake event never comes.
            if (this._finalizeTimer)
                GLib.source_remove(this._finalizeTimer);
            this._finalizeTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, FINALIZE_S + 10, () => {
                this._finalize();
                return GLib.SOURCE_REMOVE;
            });
            return;
        }
        // Woke up: one pass shortly, plus settle-debounced passes on layout events.
        if (!this._blankedAtUs)
            return;
        if (this._finalizeTimer)
            GLib.source_remove(this._finalizeTimer);
        this._finalizeTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, FINALIZE_S, () => {
            this._finalize();
            return GLib.SOURCE_REMOVE;
        });
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, WAKE_PASS_MS, () => {
            this._restorePass('post-wake');
            return GLib.SOURCE_REMOVE;
        });
        console.log('[window-memory] wake detected — restore armed');
    }

    _noteLayoutEvent() {
        const ws = global.display.get_workspace_manager().get_active_workspace();
        const ms = [];
        for (let i = 0; i < global.display.get_n_monitors(); i++) {
            const a = ws.get_work_area_for_monitor(i);
            ms.push(`${i}:${a.x},${a.y} ${a.width}x${a.height}`);
        }
        console.log(`[window-memory] layout event (${global.display.get_n_monitors()} monitors): ${ms.join(' | ')}`);
        if (!this._snapshot || !this._blankedAtUs)
            return;
        if (GLib.get_monotonic_time() - this._blankedAtUs > WAKE_WINDOW_US)
            return;
        if (this._settleTimer)
            return; // a settle window is already open; it will cover this change too
        this._settleTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SETTLE_MS, () => {
            this._settleTimer = 0;
            this._restorePass('layout settled');
            return GLib.SOURCE_REMOVE;
        });
    }

    _restorePass(reason) {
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
                    console.log(`[window-memory] pass ok ${cls} (${cur.x},${cur.y})`);
                    continue;
                }

                const savedArea = rect.width * rect.height;
                const fits = workareas.some(a => {
                    const x = Math.max(rect.x, a.x);
                    const y = Math.max(rect.y, a.y);
                    const w = Math.min(rect.x + rect.width, a.x + a.width) - x;
                    const h = Math.min(rect.y + rect.height, a.y + a.height) - y;
                    return w > 0 && h > 0 && (w * h) >= savedArea * MIN_VISIBLE_FRACTION;
                });
                if (!fits) {
                    console.log(`[window-memory] ${cls}: saved rect off-screen, skipping (${rect.x},${rect.y})`);
                    continue;
                }

                console.log(`[window-memory] ${cls}: restore (${cur.x},${cur.y} ${cur.width}x${cur.height}) -> (${rect.x},${rect.y} ${rect.width}x${rect.height}) [${reason}]`);
                win.move_resize_frame(false, rect.x, rect.y, rect.width, rect.height);
                restored++;
            } catch (e) {
                logError(e, 'window-memory: failed to restore window');
            }
        }
        if (restored > 0)
            console.log(`[window-memory] restored ${restored} window(s) [${reason}]`);
    }

    _finalize() {
        console.log('[window-memory] restore window closed');
        this._frozen = false;
        this._finalizeTimer = 0;
        this._snapshot = null;
        this._blankedAtUs = 0;
        for (const [win, entry] of this._saved) {
            try {
                entry.rect = rectOf(win);
            } catch (e) { /* window gone */ }
        }
    }
}
