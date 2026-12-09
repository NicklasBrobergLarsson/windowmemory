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

const RESTORE_DELAY_MS = 1500;   // wait for GNOME to finish re-laying out after wake
const TRACK_EPSILON = 2;         // px; ignore sub-pixel jitter when comparing rects
const DRIFT_EPSILON = 4;         // px; a window counts as "moved" beyond this
const MONITOR_CHANGE_WINDOW_US = 10 * 1000 * 1000; // monitors-changed counts as wake within 10s of a blank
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
        this._saved = new Map();      // Meta.Window -> rect (rolling, pre-blank state)
        this._snapshot = null;        // deep copy taken when the screen blanks
        this._blankedAtUs = 0;        // GLib.get_monotonic_time() at last blank
        this._restoreTimeout = 0;
        this._signals = [];

        // Track all normal windows, including existing ones.
        for (const win of global.display.list_all_windows())
            this._track(win);
        this._signals.push([global.display, global.display.connect('window-created', (_d, win) => this._track(win))]);

        // Screen blank can surface as (a) the screensaver locking, or (b) a
        // DPMS power-save transition on the Mutter side. Listen to both; the
        // second is what fires on most blank configurations.
        this._screensaverSub = Gio.DBus.session.signal_subscribe(
            'org.gnome.ScreenSaver',
            'org.gnome.ScreenSaver',
            'ActiveChanged',
            '/org/gnome/ScreenSaver',
            null,
            Gio.DBusSignalFlags.NONE,
            (_conn, _sender, _path, _iface, _signal, params) => {
                let active = false;
                try {
                    active = params.get_child_value(0).get_boolean();
                } catch (e) {
                    logError(e, 'window-memory: bad ActiveChanged payload');
                    return;
                }
                this._onBlank(active);
            });
        this._powerSaveSub = Gio.DBus.session.signal_subscribe(
            'org.gnome.Mutter.DisplayConfig',
            'org.freedesktop.DBus.Properties',
            'PropertiesChanged',
            '/org/gnome/Mutter/DisplayConfig',
            null,
            Gio.DBusSignalFlags.NONE,
            (_conn, _sender, _path, _iface, _signal, params) => {
                try {
                    const unpacked = params.deep_unpack();
                    if (unpacked[0] !== 'org.gnome.Mutter.DisplayConfig')
                        return;
                    const changed = unpacked[1] || {};
                    if (!('PowerSaveMode' in changed))
                        return;
                    let mode = changed.PowerSaveMode;
                    if (mode && typeof mode === 'object' && mode.deep_unpack)
                        mode = mode.deep_unpack();
                    this._onBlank(mode !== 0);
                } catch (e) {
                    logError(e, 'window-memory: bad PowerSaveMode payload');
                }
            });

        // Monitors re-enumerating shortly after a blank is our other wake cue.
        this._monitorsChangedId = global.backend.get_monitor_manager().connect('monitors-changed', () => {
            const now = GLib.get_monotonic_time();
            if (this._blankedAtUs && now - this._blankedAtUs < MONITOR_CHANGE_WINDOW_US)
                this._scheduleRestore();
        });
    }

    disable() {
        if (this._restoreTimeout) {
            GLib.source_remove(this._restoreTimeout);
            this._restoreTimeout = 0;
        }
        for (const [obj, id] of this._signals) {
            try { obj.disconnect(id); } catch (e) { /* already gone */ }
        }
        this._signals = [];

        if (this._screensaverSub) {
            Gio.DBus.session.signal_unsubscribe(this._screensaverSub);
            this._screensaverSub = null;
        }
        if (this._powerSaveSub) {
            Gio.DBus.session.signal_unsubscribe(this._powerSaveSub);
            this._powerSaveSub = null;
        }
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
        if (blanked) {
            // Screen blanked: freeze tracking and snapshot once. Ignore
            // repeat blank signals until we wake.
            if (this._blankedAtUs)
                return;
            this._blankedAtUs = GLib.get_monotonic_time();
            this._frozen = true;
            this._snapshot = new Map();
            for (const [win, entry] of this._saved)
                this._snapshot.set(win, { ...entry.rect });
            return;
        }
        // Woke up.
        if (this._blankedAtUs)
            this._scheduleRestore();
    }

    _scheduleRestore() {
        if (this._restoreTimeout)
            return; // already queued
        this._restoreTimeout = GLib.timeout_add(GLib.PRIORITY_DEFAULT, RESTORE_DELAY_MS, () => {
            this._restoreTimeout = 0;
            this._restore();
            return GLib.SOURCE_REMOVE;
        });
    }

    _restore() {
        this._frozen = false;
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
                if (rectsEqual(cur, rect, DRIFT_EPSILON))
                    continue; // never moved — nothing to do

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

                win.move_resize_frame(false, rect.x, rect.y, rect.width, rect.height);
                restored++;
            } catch (e) {
                logError(e, 'window-memory: failed to restore window');
            }
        }
        this._snapshot = null;
        this._blankedAtUs = 0;
        // Re-sync rolling rects to reality after restore.
        for (const [win, entry] of this._saved) {
            try {
                entry.rect = rectOf(win);
            } catch (e) { /* window gone */ }
        }
        if (restored > 0)
            console.log(`[window-memory] restored ${restored} window(s) after wake`);
    }
}
