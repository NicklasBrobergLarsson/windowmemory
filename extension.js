// Window Memory — remember window geometry across screen blank/wake cycles,
// including when GNOME temporarily drops/re-adds a monitor on DPMS and
// re-lays-out the workspace on wake.
//
// Strategy:
//   1. Track every normal window's rect CONTINUOUSLY, but only while the
//      layout is quiet (no monitors-changed / workareas-changed for
//      QUIET_MS). During wake storms we keep the last quiet positions.
//   2. On blank (ScreenShield 'active-changed'), stop updating and snapshot.
//   3. On wake (and on every monitors/workareas change in the wake window),
//      wait for quiet, then move windows back — expressed relative to the
//      monitor they were on (matched by size, so a monitor-order swap still
//      works).

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const TRACK_EPSILON = 2;
const DRIFT_EPSILON = 4;
const WAKE_WINDOW_US = 45 * 1000 * 1000;   // wake window: monitor events may re-trigger restore
const QUIET_MS = 1500;                     // layout must be quiet this long before restoring
const WAKE_PASS_MS = 1500;                 // also run one pass shortly after wake
const FINALIZE_S = 25;                     // stop managing the wake this many seconds after wake
const MIN_VISIBLE_FRACTION = 0.2;

function rectOf(win) {
    const r = win.get_frame_rect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
}

function rectsEqual(a, b, eps = TRACK_EPSILON) {
    return Math.abs(a.x - b.x) <= eps && Math.abs(a.y - b.y) <= eps &&
           Math.abs(a.width - b.width) <= eps && Math.abs(a.height - b.height) <= eps;
}

function winKey(win) {
    return `${win.get_wm_class?.() ?? 'unknown'}#${win.get_id?.() ?? 0}`;
}

function monitorRects() {
    const n = global.display.get_n_monitors();
    const rects = [];
    for (let i = 0; i < n; i++)
        rects.push(global.display.get_monitor_geometry(i));
    return rects;
}

// Find the current monitor whose size matches the saved one; if several,
// pick the one whose origin is closest to the saved origin.
function matchMonitor(savedMon, mons) {
    let best = null, bestDist = Infinity;
    for (const m of mons) {
        if (m.width !== savedMon.width || m.height !== savedMon.height)
            continue;
        const d = Math.abs(m.x - savedMon.x) + Math.abs(m.y - savedMon.y);
        if (d < bestDist) {
            bestDist = d;
            best = m;
        }
    }
    return best;
}

export default class WindowMemoryExtension {
    enable() {
        console.log('[window-memory] enabled (v10)');
        // win -> { rect, mon: {x,y,width,height} } — updated only while layout is quiet
        this._stable = new Map();
        this._ids = new Map();        // win -> [signal ids]
        this._signals = [];
        this._quietUntilUs = 0;       // layout is "unstable" until this time
        this._blankedAtUs = 0;
        this._frozen = false;
        this._settleTimer = 0;
        this._finalizeTimer = 0;

        for (const win of global.display.list_all_windows())
            this._track(win);
        this._signals.push([global.display, global.display.connect('window-created', (_d, win) => this._track(win))]);

        this._screenShield = Main.screenShield ?? null;
        if (this._screenShield) {
            this._screenShieldId = this._screenShield.connect('active-changed', () => {
                this._onBlank(this._screenShield.active);
            });
        } else {
            console.warn('[window-memory] Main.screenShield unavailable — blank/wake detection disabled');
        }

        this._signals.push([global.display, global.display.connect('workareas-changed', () => this._noteLayoutEvent())]);
        this._signals.push([global.backend.get_monitor_manager(),
            global.backend.get_monitor_manager().connect('monitors-changed', () => this._noteLayoutEvent())]);
    }

    disable() {
        for (const t of [this._settleTimer, this._finalizeTimer]) {
            if (t) { try { GLib.source_remove(t); } catch (e) { /* gone */ } }
        }
        this._settleTimer = 0;
        this._finalizeTimer = 0;
        for (const [obj, id] of this._signals) {
            try { obj.disconnect(id); } catch (e) { /* gone */ }
        }
        this._signals = [];
        if (this._screenShield && this._screenShieldId) {
            try { this._screenShield.disconnect(this._screenShieldId); } catch (e) { /* gone */ }
        }
        this._screenShield = null;
        for (const [win, ids] of this._ids)
            for (const id of ids) {
                try { win.disconnect(id); } catch (e) { /* gone */ }
            }
        this._ids.clear();
        this._stable.clear();
        this._frozen = false;
    }

    _track(win) {
        if (win.get_window_type() !== Meta.WindowType.NORMAL)
            return;
        if (this._stable.has(win))
            return;
        const ids = [];
        const onChange = () => this._onWindowGeometryChanged(win);
        ids.push(win.connect('position-changed', onChange));
        ids.push(win.connect('size-changed', onChange));
        ids.push(win.connect('unmanaged', () => {
            this._stable.delete(win);
            this._ids.delete(win);
        }));
        this._ids.set(win, ids);
        this._stable.set(win, this._currentState(win));
    }

    _currentState(win) {
        const rect = rectOf(win);
        const monIdx = win.get_monitor();
        const mons = monitorRects();
        const mon = monIdx >= 0 && monIdx < mons.length ? mons[monIdx] : { x: 0, y: 0, width: 0, height: 0 };
        return { rect, mon: { x: mon.x, y: mon.y, width: mon.width, height: mon.height } };
    }

    _onWindowGeometryChanged(win) {
        // Log every position change so we can see exactly when windows move.
        try {
            const r = win.get_frame_rect();
            const cls = win.get_wm_class?.() ?? 'window';
            const blanked = this._blankedAtUs ? ' (blank)' : '';
            console.log(`[window-memory] move ${cls}: ${r.x},${r.y} ${r.width}x${r.height}${blanked}`);
        } catch (e) { /* window died */ }

        if (this._frozen)
            return;
        // Only learn positions while the layout has been quiet for a moment;
        // during a wake storm we keep the last good state.
        if (GLib.get_monotonic_time() < this._quietUntilUs)
            return;
        try {
            this._stable.set(win, this._currentState(win));
        } catch (e) { /* window died */ }
    }

    _noteLayoutEvent() {
        const now = GLib.get_monotonic_time();
        console.log(`[window-memory] layout event (${global.display.get_n_monitors()} monitors)`);
        this._quietUntilUs = now + QUIET_MS * 1000;
        if (!this._blankedAtUs || now - this._blankedAtUs > WAKE_WINDOW_US)
            return;
        if (this._settleTimer)
            return; // one settle window is enough; it covers this change too
        this._settleTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, QUIET_MS + 200, () => {
            this._settleTimer = 0;
            this._restorePass('layout settled');
            return GLib.SOURCE_REMOVE;
        });
    }

    _onBlank(blanked) {
        console.log(`[window-memory] _onBlank(${blanked})`);
        if (blanked) {
            this._blankedAtUs = GLib.get_monotonic_time();
            this._frozen = true;
            this._quietUntilUs = this._blankedAtUs + WAKE_WINDOW_US; // absolute stop learning during wake too
            console.log(`[window-memory] blank — ${this._stable.size} window(s) tracked`);
            if (this._finalizeTimer)
                GLib.source_remove(this._finalizeTimer);
            this._finalizeTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, FINALIZE_S, () => {
                this._finalize();
                return GLib.SOURCE_REMOVE;
            });
            return;
        }
        // Woke up
        if (!this._blankedAtUs)
            return;
        this._quietUntilUs = GLib.get_monotonic_time() + WAKE_WINDOW_US;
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

    _restorePass(reason) {
        if (!this._blankedAtUs && !this._frozen)
            return;

        const workspace = global.display.get_workspace_manager().get_active_workspace();
        const mons = monitorRects();
        const workareas = mons.map((_, i) => workspace.get_work_area_for_monitor(i));

        let restored = 0;
        for (const [win, saved] of this._stable) {
            try {
                const maximized = !!(win.maximized_horizontally || win.maximized_vertically || win.maximized);
                if (win.minimized || maximized || win.fullscreen)
                    continue;

                const cur = rectOf(win);
                const cls = win.get_wm_class?.() ?? 'window';
                // Find where the same monitor lives now (matched by size).
                const monNow = matchMonitor(saved.mon, mons);
                let target = saved.rect;
                if (monNow) {
                    if (monNow.x !== saved.mon.x || monNow.y !== saved.mon.y)
                        target = { ...target, x: target.x + (monNow.x - saved.mon.x), y: target.y + (monNow.y - saved.mon.y) };
                } else {
                    console.log(`[window-memory] ${cls}: saved monitor gone, keeping saved rect`);
                }

                if (rectsEqual(cur, target, DRIFT_EPSILON)) {
                    console.log(`[window-memory] pass ok ${cls} (${cur.x},${cur.y})`);
                    continue;
                }

                const fits = workareas.some(a =>
                    target.x >= a.x && target.y >= a.y &&
                    target.x + target.width <= a.x + a.width &&
                    target.y + target.height <= a.y + a.height);
                const overlapsAny = workareas.some(a => {
                    const x = Math.max(target.x, a.x), y = Math.max(target.y, a.y);
                    const w = Math.min(target.x + target.width, a.x + a.width) - x;
                    const h = Math.min(target.y + target.height, a.y + a.height) - y;
                    return w > 0 && h > 0 && (w * h) >= target.width * target.height * MIN_VISIBLE_FRACTION;
                });
                if (!overlapsAny) {
                    console.log(`[window-memory] ${cls}: no monitor can show saved position, skipping`);
                    continue;
                }

                console.log(`[window-memory] ${cls}: restore (${cur.x},${cur.y}) -> (${target.x},${target.y} ${target.width}x${target.height}) [${reason}${fits ? '' : ', clamped'}]`);
                win.move_resize_frame(false, target.x, target.y, target.width, target.height);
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
        this._finalizeTimer = 0;
        this._blankedAtUs = 0;
        this._frozen = false;
        this._quietUntilUs = 0;
        // Refresh the stable map from reality after everything settled.
        for (const [win] of this._stable) {
            try {
                this._stable.set(win, this._currentState(win));
            } catch (e) { /* window gone */ }
        }
    }
}
