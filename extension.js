// Window Memory — keep windows where you put them across screen blank/wake
// and any GNOME re-layout (e.g. DPMS re-enumeration moving everything onto
// one monitor).
//
// Strategy:
//   * Track every normal window's frame rect continuously, but only adopt
//     positions into the "home" map when they look like deliberate user
//     actions: fewer than 2 windows changed since the last layout settle.
//     A mass move (>=2 windows at once, typically right after a monitors/
//     workareas change) is treated as a GNOME re-layout and reverted.
//   * On wake (screen shield active -> inactive) re-assert "home" positions.
//   * Positions are stored relative to monitor geometry so the map survives
//     monitor order swaps (matched by monitor size, fall back to raw rect).

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const TRACK_EPSILON = 2;
const DRIFT_EPSILON = 8;
const SETTLE_MS = 2000;          // quiet time after last layout event before acting
const ADOPT_SINGLE_MS = 1200;    // grace period to adopt single-window moves as user intent
const WAKE_PASS_MS = 1200;       // one restore pass shortly after wake
const WAKE_WINDOW_US = 45 * 1000 * 1000;
const MIN_VISIBLE_FRACTION = 0.2;
const MASS_MOVE_COUNT = 2;       // >=2 simultaneous drifts == GNOME re-layout

function rectOf(win) {
    const r = win.get_frame_rect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
}

function rectsEqual(a, b, eps = TRACK_EPSILON) {
    return Math.abs(a.x - b.x) <= eps && Math.abs(a.y - b.y) <= eps &&
           Math.abs(a.width - b.width) <= eps && Math.abs(a.height - b.height) <= eps;
}

function monKey(rect) {
    return `${rect.width}x${rect.height}`;
}

function monitorRects() {
    const n = global.display.get_n_monitors();
    const out = [];
    for (let i = 0; i < n; i++)
        out.push(global.display.get_monitor_geometry(i));
    return out;
}

export default class WindowMemoryExtension {
    enable() {
        console.log('[window-memory] enabled (v12)');
        this._home = new Map();      // win -> { rect, monKey, monOrigin }
        this._ids = new Map();       // win -> [signal ids]
        this._signals = [];
        this._dirty = new Set();     // windows changed since last settle
        this._settleTimer = 0;
        this._settleDeadlineUs = 0;
        this._blankedAtUs = 0;
        this._lastLayoutUs = 0;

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
        if (this._settleTimer) {
            try { GLib.source_remove(this._settleTimer); } catch (e) { /* gone */ }
            this._settleTimer = 0;
        }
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
        this._home.clear();
    }

    _track(win) {
        if (win.get_window_type() !== Meta.WindowType.NORMAL)
            return;
        if (this._home.has(win))
            return;
        const ids = [];
        const onChange = () => this._onWindowGeometryChanged(win);
        ids.push(win.connect('position-changed', onChange));
        ids.push(win.connect('size-changed', onChange));
        ids.push(win.connect('unmanaged', () => {
            this._home.delete(win);
            this._dirty.delete(win);
            this._ids.delete(win);
        }));
        this._ids.set(win, ids);
        this._noteDirty(win);
    }

    _currentState(win) {
        const rect = rectOf(win);
        const monIdx = win.get_monitor();
        const mons = monitorRects();
        const mon = (monIdx >= 0 && monIdx < mons.length) ? mons[monIdx] : mons[0];
        return { rect, monOrigin: { x: mon.x, y: mon.y }, monKey: monKey(mon) };
    }

    _onWindowGeometryChanged(win) {
        try {
            const r = win.get_frame_rect();
            console.log(`[window-memory] move ${win.get_wm_class?.() ?? '?'}: ${r.x},${r.y} ${r.width}x${r.height}`);
        } catch (e) { /* gone */ }
        this._noteDirty(win);
    }

    _noteDirty(win) {
        this._dirty.add(win);
        this._scheduleSettle();
    }

    _noteLayoutEvent() {
        console.log(`[window-memory] layout event (${global.display.get_n_monitors()} monitors)`);
        this._lastLayoutUs = GLib.get_monotonic_time();
        this._scheduleSettle();
    }

    _scheduleSettle() {
        if (this._settleTimer)
            return;
        this._settleTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, SETTLE_MS, () => {
            this._settleTimer = 0;
            this._settle();
            return GLib.SOURCE_REMOVE;
        });
    }

    // Called after quiet period: decide if recent changes were user intent or a GNOME re-layout.
    _settle() {
        const drifted = [];
        for (const win of this._dirty) {
            try {
                const state = this._currentState(win);
                const home = this._home.get(win);
                if (!home || !rectsEqual(state.rect, home.rect, DRIFT_EPSILON))
                    drifted.push([win, state]);
            } catch (e) { /* window died */ }
        }
        this._dirty.clear();

        if (drifted.length >= MASS_MOVE_COUNT) {
            console.log(`[window-memory] mass move of ${drifted.length} windows — restoring`);
            this._restore(drifted.map(([w]) => w), 'mass-move');
            return;
        }
        // single window (or none): treat as user intent
        for (const [win, state] of drifted) {
            console.log(`[window-memory] adopting user move for ${win.get_wm_class?.() ?? 'window'}`);
            this._home.set(win, state);
        }
    }

    _onBlank(blanked) {
        console.log(`[window-memory] _onBlank(${blanked})`);
        if (blanked) {
            this._blankedAtUs = GLib.get_monotonic_time();
            return;
        }
        if (!this._blankedAtUs)
            return;
        // Wake: GNOME often re-lays-out here. Force a restore pass shortly after,
        // regardless of how many windows drifted.
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, WAKE_PASS_MS, () => {
            this._restoreAll('post-wake');
            return GLib.SOURCE_REMOVE;
        });
    }

    _restoreAll(reason) {
        const drifted = [];
        for (const [win] of this._home) {
            try {
                const state = this._currentState(win);
                if (!rectsEqual(state.rect, this._home.get(win).rect, DRIFT_EPSILON))
                    drifted.push(win);
            } catch (e) { /* gone */ }
        }
        if (drifted.length)
            this._restore(drifted, reason);
        else
            console.log(`[window-memory] ${reason}: nothing to restore`);
    }

    _restore(windows, reason) {
        const mons = monitorRects();

        for (const win of windows) {
            const home = this._home.get(win);
            if (!home) continue;
            try {
                // find matching monitor now (same size, closest origin)
                let best = null, bestDist = Infinity;
                for (const m of mons) {
                    if (monKey(m) !== home.monKey) continue;
                    const d = Math.abs(m.x - home.monOrigin.x) + Math.abs(m.y - home.monOrigin.y);
                    if (d < bestDist) { bestDist = d; best = m; }
                }
                let target = { ...home.rect };
                if (best && (best.x !== home.monOrigin.x || best.y !== home.monOrigin.y)) {
                    target.x += best.x - home.monOrigin.x;
                    target.y += best.y - home.monOrigin.y;
                }
                const cls = win.get_wm_class?.() ?? 'window';
                const cur = rectOf(win);
                if (rectsEqual(cur, target, DRIFT_EPSILON)) continue;
                console.log(`[window-memory] restore ${cls} (${cur.x},${cur.y}) -> (${target.x},${target.y} ${target.width}x${target.height}) [${reason}]`);
                win.move_resize_frame(false, target.x, target.y, target.width, target.height);
            } catch (e) {
                logError(e, 'window-memory: restore failed');
            }
        }
    }
}
