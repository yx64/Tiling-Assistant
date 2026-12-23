import { Clutter, GLib, Meta } from '../dependencies/gi.js';
import { InjectionManager, Main } from '../dependencies/shell.js';

import { Rect } from './utility.js';
import { TilingWindowManager as Twm } from './tilingWindowManager.js';

// Panels, docks and apps take their time to follow a change of the monitors.
// After this long, windows are only touched again on the next change.
const SETTLE_SECONDS = 30;
// How often a window is put back that turns up on another monitor meanwhile.
// Something else may insist on having it there.
const MAX_RETRIES = 3;

/**
 * Where a window belongs, and where it was put.
 *
 * @typedef {object} WindowRecord
 * @property {object} owner the monitor it belongs to, see _getMonitors()
 * @property {object} monitor the one it was on before the change. Not `owner`,
 *      if it was used on another one since
 * @property {Rect} frame its place there, as well as the following ones
 * @property {Rect} [tiledRect]
 * @property {Rect|null} tileArea the work area that tile was made for, null if
 *      unknown
 * @property {Rect} [untiledRect]
 * @property {Meta.Workspace|null} workspace null for all of them
 * @property {boolean} fullscreen
 * @property {boolean} maximized
 * @property {object} host the monitor it was put on: `owner` or, while
 *      that is missing, the primary one
 * @property {Rect} hostFrame its place there
 * @property {Rect|null} hostTileArea
 * @property {Rect} [lastTiledRect] the tile it was last seen or put in
 * @property {boolean} sticky whether it is on all workspaces at the moment
 * @property {number} retries see MAX_RETRIES
 */

/**
 * Keeps windows with their monitor while monitors go away, come back or change
 * their size.
 *
 * Right before Mutter moves the windows for such a change, each window gets a
 * record of its place. After the change every window is put where its record
 * says or, while its monitor is missing, in the same spot on the primary one.
 * That only depends on the record and the present monitors, so neither the
 * order of the changes nor the time an app takes to follow them matters.
 *
 * Using a window makes the monitor it is on its own. Moving, resizing or tiling
 * it drops its record.
 *
 * Handlers look for a current event to tell what the user does from what apps,
 * extensions and Mutter do on their own.
 */
export default class MonitorRestore {
    constructor() {
        /** @type {Map<Meta.Window, WindowRecord>} */
        this._records = new Map();
        this._monitors = this._getMonitors();
        // From before Mutter moves the windows until they are put in place,
        // which takes a monitor.
        this._changing = false;
        // The windows that weren't used since the change, in the order from
        // before it on that workspace, see _restoreRecentOrder()
        this._recent = [];
        this._recentWorkspace = null;
        this._settleId = 0;

        global.backend.get_monitor_manager().connectObject(
            'monitors-changing', () => this._remember(),
            'monitors-changed', () => this._arrange(),
            this
        );
        global.display.connectObject(
            'workareas-changed', () => this._onWorkAreasChanged(),
            'window-entered-monitor', (_, index, window) => this._onEnteredMonitor(window, index),
            // Not when it begins: the monitors may change during a drag
            'grab-op-end', (_, window) => this._release(window),
            this
        );
        global.window_manager.connectObject(
            'map', (_, actor) => this._onMapped(actor.meta_window),
            'size-change', (_, actor, change) => this._onSizeChange(actor.meta_window, change),
            this
        );
        global.workspace_manager.connectObject(
            'showing-desktop-changed', () => this._onShowingDesktopChanged(),
            this
        );
        Main.overview.connectObject(
            'window-drag-begin', (_, window) => this._release(window),
            this
        );
        // Text from an input method doesn't set the user time of the window,
        // and Mutter never emits the commit signal
        this._injections = new InjectionManager();
        this._injections.overrideMethod(Main.inputMethod, 'commit', commit => text => {
            commit.call(Main.inputMethod, text);
            // Otherwise the text is for an entry of the shell
            if (!global.stage.key_focus)
                this._use(global.display.focus_window);
        });
    }

    /**
     * Goes on after the session was locked. The monitors may have changed since.
     *
     * @param {object} locked what destroy() returned then
     */
    resume(locked) {
        this._changing = true;
        this._monitors = locked.monitors;
        this._recent = locked.recent;
        this._recentWorkspace = locked.recentWorkspace;

        const windows = this._getWindows();
        locked.records.forEach((record, w) => windows.includes(w) && this._addRecord(w, record));

        // The shell makes a new list for every change, so there was none
        if (locked.shellMonitors === Main.layoutManager.monitors && !locked.isSettling) {
            this._dropSettled();
            this._changing = !this._monitors.length;
        } else {
            // Mutter moved the windows, even if the monitors are the same again
            this._monitors = [];
            this._arrange();
        }
    }

    /**
     * @returns {object|null} what resume() takes, if the session gets locked
     */
    destroy() {
        const { isLocked } = Main.sessionMode;
        const isSettling = !!this._settleId;
        if (isLocked)
            this._remember();

        global.backend.get_monitor_manager().disconnectObject(this);
        global.display.disconnectObject(this);
        global.window_manager.disconnectObject(this);
        global.workspace_manager.disconnectObject(this);
        Main.overview.disconnectObject(this);
        this._injections.clear();
        this._records.forEach((_, w) => w.disconnectObject(this));
        this._stopSettling();

        return isLocked
            ? {
                records: this._records,
                isSettling,
                monitors: this._monitors,
                recent: this._recent,
                recentWorkspace: this._recentWorkspace,
                shellMonitors: Main.layoutManager.monitors
            }
            : null;
    }

    /**
     * @param {Meta.Window} window
     * @returns {boolean} whether a change of its workspace is dealt with here
     */
    handles(window) {
        return this._records.has(window);
    }

    /**
     * @returns {boolean} whether what happens to windows isn't the user's doing
     */
    isChanging() {
        return this._changing;
    }

    /**
     * @param {Meta.Window} window
     * @returns {boolean} whether `window` is a tooltip, a menu or the like
     */
    _isPopup(window) {
        return window.is_override_redirect() || window.get_window_type() === Meta.WindowType.DROPDOWN_MENU;
    }

    _getWindows() {
        return global.display.get_tab_list(Meta.TabList.NORMAL_ALL, null)
            // Without a size, the app has yet to draw the window
            .filter(w => !this._isPopup(w) && w.get_frame_rect().width);
    }

    /**
     * @returns {Meta.Window[]} those on the active workspace, the most recent
     *      one first
     */
    _getRecentWindows() {
        const workspace = global.workspace_manager.get_active_workspace();
        return global.display.get_tab_list(Meta.TabList.NORMAL_ALL_MRU, workspace)
            .filter(w => w.get_frame_rect().width);
    }

    _getMonitors() {
        const workspace = global.workspace_manager.get_active_workspace();
        return global.backend.get_monitor_manager().get_logical_monitors().map(logicalMonitor => {
            const index = logicalMonitor.get_number();
            const [monitor] = logicalMonitor.get_monitors();
            const connector = monitor.get_connector();
            return {
                index,
                connector,
                isPrimary: index === global.display.get_primary_monitor(),
                // Monitors of the same model can have the same serial number,
                // so go by the connector. A projector on the connector of a
                // monitor isn't that monitor, though.
                id: [connector, monitor.get_vendor(), monitor.get_product()].join(':'),
                rect: new Rect(global.display.get_monitor_geometry(index)),
                workArea: new Rect(workspace.get_work_area_for_monitor(index))
            };
        });
    }

    /**
     * Windows are put right until some time after the last change.
     */
    _startSettling() {
        this._stopSettling();
        this._settleId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, SETTLE_SECONDS, () => {
            this._settleId = 0;
            this._dropSettled();
            return GLib.SOURCE_REMOVE;
        });
    }

    _stopSettling() {
        if (this._settleId)
            GLib.Source.remove(this._settleId);
        this._settleId = 0;
    }

    /**
     * Forgets the windows that are back on their monitor, unless that has
     * another size now or they still have to get back to their tile.
     */
    _dropSettled() {
        this._recent = [];
        this._records.forEach(({ owner }, w) => {
            const home = this._monitors.find(m => m.id === owner.id);
            if (w.get_monitor() === home?.index &&
                home.rect.width === owner.rect.width &&
                home.rect.height === owner.rect.height &&
                !this._isFullscreenTile(w))
                this._removeRecord(w);
        });
    }

    _isFullscreenTile(w) {
        return w.fullscreen && !!w.tiledRect;
    }

    _remember() {
        // Since the last change, the windows are still waiting for a monitor
        if (this._changing)
            return;

        this._changing = true;
        this._recentWorkspace = global.workspace_manager.get_active_workspace();
        // Mutter may bring windows of other workspaces to this one
        this._recent = [...new Set([...this._getRecentWindows(), ...this._getWindows()])];
        this._getWindows().forEach(w => {
            const record = this._records.get(w);
            if (record && !this._wasRearranged(w, record))
                return;

            this._removeRecord(w);
            // The app may still have to draw a tiled window on its monitor.
            // Mutter's monitors are the new ones already.
            const monitor = w.tiledRect
                ? this._monitors.find(m => m.rect.containsPoint(w.tiledRect.center))
                : this._monitors.find(m => m.index === w.get_monitor());
            if (monitor)
                this._addRecord(w, this._createRecord(w, monitor));
        });
    }

    _createRecord(w, monitor) {
        const frame = new Rect(w.get_frame_rect());
        // A dock may leave its space to a fullscreen window for the time being,
        // or have got larger since the window was tiled
        const isTileArea = !w.fullscreen && w.tiledRect && monitor.workArea.containsRect(w.tiledRect);
        const tileArea = isTileArea ? monitor.workArea : null;
        return {
            owner: monitor,
            monitor,
            frame,
            tiledRect: w.tiledRect?.copy(),
            tileArea,
            lastTiledRect: w.tiledRect?.copy(),
            untiledRect: w.untiledRect?.copy(),
            workspace: this._getWorkspace(w),
            fullscreen: w.fullscreen,
            maximized: w.is_maximized(),
            // It is in place already, if nothing turns out to have changed
            host: monitor,
            hostFrame: frame,
            hostTileArea: tileArea,
            retries: 0
        };
    }

    _getWorkspace(w) {
        return w.is_on_all_workspaces() ? null : w.get_workspace();
    }

    _addRecord(w, record) {
        this._records.set(w, record);
        record.sticky = w.is_on_all_workspaces();
        w.connectObject(
            'notify::user-time', () => this._onUserTimeChanged(w),
            // By a click on the dock, for example. A click on the window or a
            // shortcut comes with user time.
            'notify::minimized', () => Clutter.get_current_event() && this._use(w),
            'notify::fullscreen', () => this._onFullscreenChanged(w),
            'workspace-changed', () => this._onWorkspaceChanged(w),
            // By a shortcut, for example
            'position-changed', () => Clutter.get_current_event() && this._release(w),
            'unmanaging', () => this._removeRecord(w),
            this
        );
    }

    _removeRecord(w) {
        if (this._records.delete(w))
            w.disconnectObject(this);
    }

    /**
     * From now on its place in the order is up to the user as well.
     */
    _dropFromRecent(w) {
        this._recent = this._recent.filter(other => other !== w);
    }

    /**
     * @returns {Meta.Window[]} the window and its dialogs, or that of a dialog
     */
    _getFamily(window) {
        const root = window.find_root_ancestor();
        return [...this._records.keys()].filter(w => w.find_root_ancestor() === root);
    }

    /**
     * The window was used where it is, so that is its monitor now. It may still
     * have to get to its place there. That keeps following from its place before
     * the change, as the work areas may be on their way to the final ones.
     */
    _use(window) {
        if (!window || this._changing)
            return;

        this._getFamily(window).forEach(w => {
            const record = this._records.get(w);
            const isInPlace = !this._settleId && !this._isFullscreenTile(w);
            this._dropFromRecent(w);
            if (isInPlace || this._wasRearranged(w, record))
                this._removeRecord(w);
            else
                Object.assign(record, { owner: record.host, workspace: this._getWorkspace(w) });
        });
    }

    /**
     * The window was moved, resized or tiled, so leave it alone.
     */
    _release(window) {
        if (!window || this._changing)
            return;

        this._getFamily(window).forEach(w => {
            this._dropFromRecent(w);
            this._removeRecord(w);
        });
    }

    /**
     * Not everything that rearranges windows does so in an input event. When
     * two tiled windows are resized together, only one gets the input.
     */
    _wasRearranged(w, { lastTiledRect, fullscreen, maximized }) {
        return w.fullscreen !== fullscreen || w.is_maximized() !== maximized ||
            (w.tiledRect ? !lastTiledRect?.equal(w.tiledRect) : !!lastTiledRect);
    }

    _arrange() {
        const before = this._monitors;
        this._monitors = this._getMonitors();
        // Nowhere to put the windows until the next change
        if (!this._monitors.length) {
            this._stopSettling();
            return;
        }

        // Mutter also reports changes that change nothing. With one monitor
        // there is nowhere it could move a window to either.
        const [now] = this._monitors;
        if (!this._settleId && before.length === 1 && this._monitors.length === 1 &&
            before[0].id === now.id && before[0].rect.equal(now.rect)) {
            this._dropSettled();
            this._changing = false;
            return;
        }

        this._startSettling();
        this._records.forEach(record => (record.retries = 0));
        this._placeWindows([...this._records.keys()]);
    }

    /**
     * Panels and docks reserve their space some time after the change.
     */
    _onWorkAreasChanged() {
        // _arrange() is still to come
        if (this._changing)
            return;

        this._monitors = this._getMonitors();
        if (this._settleId)
            this._placeWindows([...this._records.keys()].filter(w => w.tiledRect));
    }

    _placeWindows(windows) {
        this._changing = true;
        try {
            windows.forEach(w => {
                const record = this._records.get(w);
                // The app may have done that while the session was locked
                if (record.tiledRect && !w.fullscreen)
                    record.fullscreen = false;
                if (this._wasRearranged(w, record)) {
                    this._dropFromRecent(w);
                    this._removeRecord(w);
                } else {
                    this._place(w, record);
                }
            });
            this._restoreRecentOrder();
        } finally {
            this._changing = false;
        }
    }

    _place(w, record) {
        const { owner, monitor, frame, tiledRect, tileArea, untiledRect } = record;
        const home = this._monitors.find(m => m.id === owner.id);
        const primary = this._monitors.find(m => m.isPrimary);
        // Another monitor on the connector of its own is likely a projector
        const host = home ??
            [primary, ...this._monitors].find(m => m.connector !== owner.connector) ??
            primary;
        // A dock may leave its space to a fullscreen window for the time being.
        // Don't enlarge a tile for that, once it was used here.
        const isAreaKept = tiledRect && owner.id !== monitor.id && host.id === record.host.id &&
            host.rect.equal(record.host.rect) && host.isPrimary === record.host.isPrimary &&
            global.display.get_monitor_in_fullscreen(host.index) && host.workArea.containsRect(record.hostTileArea);
        const hostArea = isAreaKept ? record.hostTileArea : host.workArea;
        record.host = host;
        record.hostFrame = this._moved(frame, monitor.rect, host.rect);

        // Mutter keeps attached dialogs centered on their window
        if (w.is_attached_dialog())
            return;

        // Right away, however long the app takes to resize the window
        if (w.get_monitor() !== host.index)
            w.move_to_monitor(host.index);

        let rect = record.hostFrame;
        if (tiledRect) {
            // The panel and docks reserve the same space as before, if maybe not
            // yet or not while another window is fullscreen
            const isSameArea = home?.id === monitor.id && home.rect.equal(monitor.rect) &&
                (!tileArea || home.isPrimary === monitor.isPrimary && home.workArea.containsRect(tiledRect));
            record.hostTileArea = isSameArea ? tileArea : hostArea;
            w.tiledRect = isSameArea
                ? tiledRect.copy()
                : this._scaled(tiledRect, tileArea ?? monitor.workArea.union(tiledRect), hostArea);
            w.untiledRect = untiledRect && this._moved(untiledRect, monitor.rect, host.rect);
            record.lastTiledRect = w.tiledRect.copy();
            Twm.saveTileState(w);
            rect = w.tiledRect.addGaps(record.hostTileArea ?? host.workArea, host.index);
        }

        // Not a user action: that would bring the window to this workspace
        if (!w.fullscreen && !w.is_maximized())
            w.move_resize_frame(false, rect.x, rect.y, rect.width, rect.height);

        this._restoreWorkspace(w, record);
    }

    /**
     * Mutter forgets the workspace of a window as soon as it is on a monitor
     * without workspaces, even if it only passes that on the way to its own.
     */
    _restoreWorkspace(w, { workspace, host }) {
        const manager = global.workspace_manager;
        const workspaces = Array.from({ length: manager.n_workspaces }, (_, i) => manager.get_workspace_by_index(i));
        // It may have been removed meanwhile
        if (workspaces.includes(workspace)) {
            const isSticky = w.is_on_all_workspaces();
            // Until the app answers, the shell would remove it as empty
            Main.wm.keepWorkspaceAlive(workspace, isSticky && host.isPrimary ? SETTLE_SECONDS * 1000 : 0);
            if (!isSticky && w.get_workspace() !== workspace)
                w.change_workspace(workspace);
        }
        if (w.tiledRect)
            w.tiledWorkspace = w.get_workspace();
    }

    /**
     * For floating windows, which keep their size.
     *
     * @returns {Rect} `rect` in the same spot of another monitor: centered if
     *      it was, or in the same corner
     */
    _moved(rect, from, to) {
        const move = (offset, size, length, newLength) => length === newLength || length <= size
            ? offset
            : Math.round(offset / (length - size) * Math.max(0, newLength - size));
        return new Rect(
            to.x + move(rect.x - from.x, rect.width, from.width, to.width),
            to.y + move(rect.y - from.y, rect.height, from.height, to.height),
            rect.width,
            rect.height
        );
    }

    /**
     * For tiles. Scales each edge on its own, so that adjacent tiles stay
     * adjacent. The middle stays the middle: tiles are split at the floored
     * middle, which scaling misses by a pixel where a length is odd.
     *
     * @returns {Rect} `rect` with the same place in another work area
     */
    _scaled(rect, from, to) {
        const scale = (offset, length, newLength) => offset === Math.floor(length / 2)
            ? Math.floor(newLength / 2)
            : Math.round(offset / length * newLength);
        const x = to.x + scale(rect.x - from.x, from.width, to.width);
        const y = to.y + scale(rect.y - from.y, from.height, to.height);
        const x2 = to.x + scale(rect.x2 - from.x, from.width, to.width);
        const y2 = to.y + scale(rect.y2 - from.y, from.height, to.height);
        return new Rect(x, y, x2 - x, y2 - y);
    }

    /**
     * Changing workspaces, as when a window enters or leaves the only monitor
     * that has them, makes it the most recent one. Alt-tab goes by that, and
     * extensions activate the most recent window. So put the windows nobody
     * used since the change back in their order.
     */
    _restoreRecentOrder() {
        const workspace = global.workspace_manager.get_active_workspace();
        if (!this._recent.length || workspace !== this._recentWorkspace)
            return;

        const recent = this._getRecentWindows();
        const isUsed = w => w.has_focus() || !this._recent.includes(w);
        const wanted = [
            ...recent.filter(isUsed),
            ...this._recent.filter(w => recent.includes(w) && !isUsed(w))
        ];
        if (wanted.every((w, i) => w === recent[i]))
            return;

        // Mutter only does this together with raising the window, also above
        // those of other workspaces
        const stacked = global.display.sort_windows_by_stacking(this._getWindows());
        wanted.reverse().forEach(w => w.raise_and_make_recent_on_workspace(workspace));
        stacked.forEach(w => w.raise());
    }

    /**
     * An app that answers late to an earlier request takes its window to where
     * that one was for. Also when it arrives where it should, it may be on
     * another workspace now and is the most recent window.
     */
    _onEnteredMonitor(w, index) {
        const record = this._records.get(w);
        if (!record || this._changing || !this._settleId || global.display.is_grabbed())
            return;

        if (index === record.host.index || record.retries++ < MAX_RETRIES)
            this._placeWindows([w]);
    }

    /**
     * An app that opens a dialog was used. Its tooltips and menus don't count.
     */
    _onMapped(window) {
        if (!this._isPopup(window))
            this._use(window.get_transient_for());
    }

    /**
     * Comes before a window moves to another monitor by a shortcut or its menu.
     * The app may answer to that outside of the input event.
     */
    _onSizeChange(window, change) {
        if (change === Meta.SizeChange.MONITOR_MOVE && Clutter.get_current_event())
            this._release(window);
    }

    /**
     * Only counts for the windows this hides: the signal also comes when
     * switching between a workspace that shows the desktop and one that doesn't.
     */
    _onShowingDesktopChanged() {
        if (!Clutter.get_current_event())
            return;

        this._records.forEach((_, w) => {
            if (!w.minimized && !w.showing_on_its_workspace())
                this._use(w);
        });
    }

    /**
     * Mutter puts the window back where it was before it was fullscreen. That
     * may be on another monitor, so put a tiled window in its tile.
     */
    _onFullscreenChanged(w) {
        const record = this._records.get(w);
        if (this._changing || w.fullscreen || !record.tiledRect)
            return;

        // Docks reserve their space again some time after this, too
        this._startSettling();
        this._placeWindows([w]);
    }

    _onWorkspaceChanged(w) {
        const record = this._records.get(w);
        const wasSticky = record.sticky;
        record.sticky = w.is_on_all_workspaces();
        // Mutter does this to a window that enters or leaves a monitor without
        // workspaces
        const isPassing = record.sticky ? !w.is_on_primary_monitor() : wasSticky;
        if (this._changing || isPassing)
            return;

        if (Twm.isInsertingWorkspace()) {
            record.workspace = w.get_workspace();
            if (w.tiledRect)
                w.tiledWorkspace = w.get_workspace();
        } else {
            this._release(w);
            if (w.tiledRect)
                Twm.onWindowWorkspaceChanged(w);
        }
    }

    /**
     * Input to the window or its activation. Without an event it is another
     * part of the shell that hands the focus on.
     */
    _onUserTimeChanged(w) {
        const event = Clutter.get_current_event();
        if (!event)
            return;

        // Or a key that activates it, as alt-tab does: it isn't focused yet
        if (event.type() !== Clutter.EventType.KEY_PRESS || !w.has_focus()) {
            this._use(w);
            return;
        }

        // The focused window gets the time of every key press, also of those
        // that are for the shell
        const { NONE, ACTIVATE_WINDOW_MENU, MOVE_TO_CENTER } = Meta.KeyBindingAction;
        const action = global.display.get_keybinding_action(event.get_key_code(), event.get_state());
        const key = event.get_key_symbol();
        const isModifier = key >= Clutter.KEY_Shift_L && key <= Clutter.KEY_Hyper_R ||
            key === Clutter.KEY_ISO_Level3_Shift;
        // The shortcuts in this range are those for the focused window
        if (action >= ACTIVATE_WINDOW_MENU && action <= MOVE_TO_CENTER)
            this._release(w);
        else if (action === NONE && !isModifier)
            this._use(w);
    }
}
