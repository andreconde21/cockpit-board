import { Notice, Plugin, TFile, debounce } from "obsidian";
import type { ObsidianProtocolData } from "obsidian";
import type { CardFrontmatter, CockpitBoardSettings, TimerData, PomodoroSession } from "./types";
import { VIEW_TYPE, DEFAULT_SETTINGS, DEFAULT_COLUMNS } from "./constants";
import { CockpitBoardView } from "./CockpitBoardView";
import { CockpitBoardSettingTab } from "./CockpitBoardSettingTab";
import { checkRecurring } from "./recurring";
import { archiveDoneCards } from "./archive/AutoArchive";
import { deletedSeenKeys, syncAllExternalCalendars, type ExternalSeenMap } from "./external-calendar/sync";
import { scheduleNotifications } from "./notifications";
import { NtfyReminders } from "./ntfy-sync";
import { PomodoroEngine } from "./pomodoro";
import { formatDateLocal, getTomorrow, parseDate, todayStr } from "./ui/dom-helpers.js";
import { isInFolder } from "./vault-helpers";
import { CardActions } from "./agent/card-actions";
import { assignMissingIds, cardFiles, ensureCardId, findDuplicateIds, frontmatterId } from "./agent/card-id";
import { cardTitle } from "./agent/context";
import { cleanOldRuns } from "./agent/launcher";
import type { RefFormat } from "./agent/context";

export default class CockpitBoardPlugin extends Plugin {
  settings!: CockpitBoardSettings;
  activeTimers = new Map<string, TimerData>();
  pomodoro!: PomodoroEngine;
  cardActions!: CardActions;
  ntfy!: NtfyReminders;
  private _dismissedRecurring: Record<string, string> = {};
  private _externalSeen: ExternalSeenMap = {};
  private _externalSyncing = false;
  private _lastExternalSyncMs = 0;
  private _notifiedToday = new Set<string>();
  private _statusBarEl: HTMLElement | null = null;
  private _ntfyReady = false;

  async onload(): Promise<void> {
    await this.loadSettings();
    this.cardActions = new CardActions(this);
    this.ntfy = new NtfyReminders(this.app, () => this.settings);

    this.pomodoro = new PomodoroEngine(
      this.settings,
      () => this.updateStatusBar(),
      (session) => { void this.onPomodoroWorkComplete(session); },
    );

    this.registerView(VIEW_TYPE, (leaf) => new CockpitBoardView(leaf, this));

    // Deep link: obsidian://cockpit-board?vault=MyVault&view=board|calendar|archive
    // Quick-add: obsidian://cockpit-board?vault=MyVault&quickadd=Buy+milk&due=today
    // Works on desktop, Android and iOS — pin those URLs as home-screen
    // shortcuts for one-tap access. Cold-start safe: onLayoutReady runs
    // immediately when the layout is already ready.
    this.registerObsidianProtocolHandler("cockpit-board", (params) => {
      this.app.workspace.onLayoutReady(() => {
        if (typeof params.quickadd === "string") void this.quickAddFromUri(params);
        else if (typeof params.card === "string") void this.openCardFromUri(params.card);
        else {
          const view = typeof params.view === "string" ? params.view : undefined;
          void this.openFromUri(view);
        }
      });
    });

    this.addCommand({
      id: "open",
      name: "Open board",
      callback: () => { void this.activateView(); },
    });

    this.addCommand({
      id: "open-archive",
      name: "Open archive search",
      callback: () => { void this.openFromUri("archive"); },
    });

    this.addCommand({
      id: "open-calendar",
      name: "Open calendar view",
      callback: () => { void this.openFromUri("calendar"); },
    });

    this.addCommand({
      id: "archive-done",
      name: "Archive done cards now",
      callback: () => { void this.runAutoArchive(true); },
    });

    this.addCommand({
      id: "sync-external-calendars",
      name: "Sync external calendars now",
      callback: () => { void this.syncExternalCalendars(true); },
    });

    this.addCardCommands();

    // Copy (and later agent) items in the tab header "..." menu and the file
    // explorer, for files in the tasks or archive folder.
    this.registerEvent(this.app.workspace.on("file-menu", (menu, file) => {
      if (!this.cardActions.isCard(file)) return;
      menu.addSeparator();
      this.cardActions.addCardItems(menu, file);
    }));

    this.addRibbonIcon("layout-grid", "Cockpit board", () => { void this.activateView(); });
    this.addSettingTab(new CockpitBoardSettingTab(this.app, this));

    // Status bar for pomodoro
    if (this.settings.pomodoroEnabled) {
      this._statusBarEl = this.addStatusBarItem();
      this._statusBarEl.setText("");
    }

    // Timer tick — update active timer displays every 10 seconds
    this.registerInterval(window.setInterval(() => {
      for (const [path, timer] of Array.from(this.activeTimers)) {
        const elapsed = Math.floor((Date.now() - timer.startTime) / 60000) + timer.previousMinutes;
        const el = activeDocument.querySelector(`.cockpit-card[data-path="${CSS.escape(path)}"] .cockpit-timer-display`);
        if (el) {
          const h = Math.floor(elapsed / 60);
          const m = elapsed % 60;
          el.textContent = h > 0 ? `\u25B6 ${h}h${m}m` : `\u25B6 ${m}m`;
        }
      }
    }, 10000));

    // Track deleted recurring tasks
    this.registerEvent(this.app.vault.on("delete", (file) => {
      if (isInFolder(file.path, this.settings.folder) && file.name.includes("-recurring")) {
        const slug = file.name.replace("-recurring.md", "");
        void this.dismissRecurringTask(slug);
      }
    }));

    this.app.workspace.onLayoutReady(() => {
      void this.loadDismissedRecurring().then(() => {
        void this.checkRecurring();
        this.runNotifications();
        if (this.settings.autoArchiveEnabled) void this.runAutoArchive();
        void this.syncExternalCalendars(false);
      });
      // The metadata cache is complete once it has resolved every file.
      this.registerEvent(this.app.metadataCache.on("resolved", () => this.reportDuplicateIds()));
      if (this.cardActions.agentsEnabled()) void cleanOldRuns();
      this.startPhoneReminders();
    });

    // Recurring + auto-archive check every hour
    this.registerInterval(window.setInterval(() => {
      void this.checkRecurring();
      this.runNotifications();
      if (this.settings.autoArchiveEnabled) void this.runAutoArchive();
      void this.syncExternalCalendars(false);
    }, 3600000));

    // External calendar ticker — honors the configured interval without
    // re-registering when settings change. Checked every minute.
    this.registerInterval(window.setInterval(() => {
      const minutes = Math.max(5, this.settings.externalSyncIntervalMinutes || 60);
      if (Date.now() - this._lastExternalSyncMs >= minutes * 60000) {
        void this.syncExternalCalendars(false);
      }
    }, 60000));

    // Notification check every 30 seconds — a one-minute lead time cannot
    // fire reliably on a coarser tick.
    this.registerInterval(window.setInterval(() => {
      this.runNotifications();
    }, 30000));
  }

  onunload(): void {
    for (const [path, timer] of Array.from(this.activeTimers)) {
      const elapsed = Math.floor((Date.now() - timer.startTime) / 60000) + timer.previousMinutes;
      const file = this.app.vault.getAbstractFileByPath(path);
      if (file instanceof TFile) {
        void this.app.fileManager.processFrontMatter(file, (fm: CardFrontmatter) => { fm.time_spent = elapsed; });
      }
    }
    this.activeTimers.clear();
    this.pomodoro.destroy();
  }

  // ── Card references ──
  private addCardCommands(): void {
    const activeCard = (): TFile | null => {
      const file = this.app.workspace.getActiveFile();
      return this.cardActions.isCard(file) ? file : null;
    };
    const copyCommand = (id: string, name: string, format: RefFormat) => this.addCommand({
      id,
      name,
      checkCallback: (checking) => {
        const file = activeCard();
        if (!file) return false;
        if (!checking) void this.cardActions.copy(file, format);
        return true;
      },
    });
    copyCommand("copy-card-id", "Copy card ID", "id");
    copyCommand("copy-card-path", "Copy card path", "path");
    copyCommand("copy-card-context", "Copy card as agent context", "context");
    this.addCommand({
      id: "copy-card-reference",
      name: "Copy card reference...",
      checkCallback: (checking) => {
        const file = activeCard();
        if (!file) return false;
        if (!checking) this.cardActions.pickReference(file);
        return true;
      },
    });
    const agentCommand = (id: string, name: string, run: (file: TFile) => void) => this.addCommand({
      id,
      name,
      checkCallback: (checking) => {
        const file = activeCard();
        if (!file || !this.cardActions.agentsEnabled()) return false;
        if (!checking) run(file);
        return true;
      },
    });
    agentCommand("start-agent", "Start agent on current card...", (f) => this.cardActions.openLaunchDialog(f));
    agentCommand("start-default-agent", "Start default agent on current card", (f) => { void this.cardActions.quickStart(f); });
    this.addCommand({
      id: "assign-card-ids",
      name: "Assign an ID to cards without one",
      callback: () => { void this.assignCardIds(); },
    });
  }

  async assignCardIds(): Promise<void> {
    if (!this.settings.assignCardIds) {
      new Notice("Turn on card ID assignment in settings first.");
      return;
    }
    const changed = await assignMissingIds(this.app, this.settings);
    new Notice(changed ? `Assigned ${changed} card ID${changed === 1 ? "" : "s"}` : "Every card already has a unique ID");
  }

  private _duplicatesReported = false;
  /** Once per session: two devices offline can hand out the same number. */
  private reportDuplicateIds(): void {
    if (this._duplicatesReported || !this.settings.assignCardIds) return;
    this._duplicatesReported = true;
    const dupes = findDuplicateIds(this.app, this.settings);
    if (dupes.size === 0) return;
    const list = Array.from(dupes.entries()).slice(0, 5).map(([id, files]) => `${id} (${files.length} cards)`).join(", ");
    new Notice(`Cockpit board: duplicate card IDs: ${list}. Run "Assign an ID to cards without one" to renumber the newer cards.`, 10000);
  }

  /** obsidian://cockpit-board?vault=X&card=<id or vault path>: open that card. */
  async openCardFromUri(ref: string): Promise<void> {
    const file = this.findCard(ref.trim());
    if (!file) {
      new Notice(`Card not found: ${ref}`);
      await this.openFromUri("board");
      return;
    }
    await this.openFromUri("board");
    const view = this.app.workspace.getLeavesOfType(VIEW_TYPE)[0]?.view as CockpitBoardView | undefined;
    if (view) await view.openCard({ file, displayTitle: cardTitle(this.app, file) });
  }

  /** A card by vault path (with or without .md), `id:`, or basename. */
  findCard(ref: string): TFile | null {
    if (!ref) return null;
    for (const path of [ref, `${ref}.md`]) {
      const f = this.app.vault.getAbstractFileByPath(path);
      if (f instanceof TFile) return f;
    }
    const files = cardFiles(this.app, this.settings);
    const lower = ref.toLowerCase();
    return files.find((f) => frontmatterId(this.app, f).toLowerCase() === lower)
      ?? files.find((f) => f.basename.toLowerCase() === lower)
      ?? null;
  }

  // ── Pomodoro ──
  startPomodoro(cardPath: string): void {
    // Stop any free-form timer on this card
    if (this.activeTimers.has(cardPath)) {
      const timer = this.activeTimers.get(cardPath)!;
      const elapsed = Math.floor((Date.now() - timer.startTime) / 60000) + timer.previousMinutes;
      this.activeTimers.delete(cardPath);
      const file = this.app.vault.getAbstractFileByPath(cardPath);
      if (file instanceof TFile) {
        void this.app.fileManager.processFrontMatter(file, (fm: CardFrontmatter) => { fm.time_spent = elapsed; });
      }
    }
    this.pomodoro.start(cardPath);
    this.updateStatusBar();
  }

  stopPomodoro(): void {
    this.pomodoro.stop();
    this.updateStatusBar();
  }

  private async onPomodoroWorkComplete(session: PomodoroSession): Promise<void> {
    const file = this.app.vault.getAbstractFileByPath(session.cardPath);
    if (file instanceof TFile) {
      await this.app.fileManager.processFrontMatter(file, (fm: CardFrontmatter) => {
        fm.pomodoros = (typeof fm.pomodoros === "number" ? fm.pomodoros : 0) + 1;
        fm.time_spent = (typeof fm.time_spent === "number" ? fm.time_spent : 0) + this.settings.pomodoroWork;
      });
    }
    // Refresh the board to show updated pomodoro count
    const leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE)[0];
    if (leaf?.view) void (leaf.view as CockpitBoardView).render();
  }

  private updateStatusBar(): void {
    if (!this._statusBarEl) {
      if (this.settings.pomodoroEnabled) {
        this._statusBarEl = this.addStatusBarItem();
      } else return;
    }
    const text = this.pomodoro.getStatusText();
    this._statusBarEl.setText(text);
  }

  ensureStatusBar(): void {
    if (this.settings.pomodoroEnabled && !this._statusBarEl) {
      this._statusBarEl = this.addStatusBarItem();
    }
    if (!this.settings.pomodoroEnabled && this._statusBarEl) {
      this._statusBarEl.remove();
      this._statusBarEl = null;
    }
    this.pomodoro.updateSettings(this.settings);
  }

  // ── Recurring ──
  async checkRecurring(): Promise<void> {
    const created = await checkRecurring(this.settings, this._dismissedRecurring, this.app);
    if (created.length > 0) {
      await this.saveDismissedRecurring();
    }
  }

  // ── External calendars (one-way editable import) ──
  async syncExternalCalendars(manual = false): Promise<void> {
    const sources = this.settings.externalCalendars || [];
    if (!sources.some((s) => s.enabled && (s.url.trim() || s.filePath.trim()))) {
      if (manual) new Notice("Add an external calendar in settings first (ICS URL or .ics file).");
      return;
    }
    if (!this.settings.folder) {
      if (manual) new Notice("Set a tasks folder in settings first.");
      return;
    }
    if (this._externalSyncing) return;
    this._externalSyncing = true;
    try {
      const results = await syncAllExternalCalendars(this.app, this.settings, this._externalSeen, {
        notify: manual,
      });
      this._lastExternalSyncMs = Date.now();
      await this.saveExternalSeen();
      await this.saveSettings();
      const created = results.reduce((n, r) => n + r.created, 0);
      if (created > 0) {
        const leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE)[0];
        if (leaf?.view) void (leaf.view as CockpitBoardView).render();
      }
    } finally {
      this._externalSyncing = false;
    }
  }

  /**
   * Forget upcoming meetings of one calendar whose cards were deleted, then
   * sync, so they are imported again. A card that was only moved or renamed
   * still carries its external_uid and is left alone.
   */
  async reimportDeletedMeetings(sourceId: string): Promise<void> {
    const liveKeys = new Set<string>();
    for (const file of this.app.vault.getMarkdownFiles()) {
      const uid: unknown = this.app.metadataCache.getFileCache(file)?.frontmatter?.external_uid;
      if (typeof uid === "string") liveKeys.add(uid);
    }
    const keys = deletedSeenKeys(this._externalSeen, sourceId, liveKeys, todayStr());
    if (keys.length === 0) {
      new Notice("No deleted upcoming meetings to import again.");
      return;
    }
    for (const key of keys) delete this._externalSeen[key];
    await this.saveExternalSeen();
    new Notice(`Importing ${keys.length} deleted meeting${keys.length === 1 ? "" : "s"} again…`);
    await this.syncExternalCalendars(true);
  }

  // ── Auto-archive ──
  async runAutoArchive(manual = false): Promise<void> {
    if (!this.settings.folder || !this.settings.archiveFolder) {
      if (manual) new Notice("Set both a tasks folder and an archive folder in settings first.");
      return;
    }
    const { moved, skipped } = await archiveDoneCards(this.app, this.settings);
    const cards = (n: number) => `${n} card${n === 1 ? "" : "s"}`;
    if (manual) {
      new Notice(`Archived ${cards(moved)}${skipped > 0 ? `, skipped ${skipped}` : ""}`);
    } else if (moved > 0) {
      new Notice(`Cockpit board: archived ${cards(moved)}`);
    }
    if (moved > 0) {
      const leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE)[0];
      if (leaf?.view) void (leaf.view as CockpitBoardView).render();
    }
  }

  // ── Phone reminders (ntfy) ──
  private startPhoneReminders(): void {
    // Wait for the first full resolve, so the cache has read every card. A
    // plugin enabled mid-session may never see one; the timer covers that,
    // and files still unread then are held as last seen. The first resolve
    // syncs again either way, with every card read.
    let resolvedOnce = false;
    const ready = () => {
      this._ntfyReady = true;
      void this.ntfy.sync();
    };
    this.registerEvent(this.app.metadataCache.on("resolved", () => {
      if (resolvedOnce) return;
      resolvedOnce = true;
      ready();
    }));
    this.registerInterval(window.setTimeout(() => { if (!this._ntfyReady) ready(); }, 15000));

    const armSoon = debounce(() => { void this.ntfy.sync(); }, 5000, true);
    this.register(() => { armSoon.cancel(); });
    const touches = (...paths: string[]) => this._ntfyReady && this.settings.ntfyEnabled &&
      paths.some((p) => isInFolder(p, this.settings.folder));
    this.registerEvent(this.app.metadataCache.on("changed", (file) => { if (touches(file.path)) armSoon(); }));
    this.registerEvent(this.app.vault.on("delete", (file) => { if (touches(file.path)) armSoon(); }));
    this.registerEvent(this.app.vault.on("rename", (file, oldPath) => { if (touches(file.path, oldPath)) armSoon(); }));

    // Cards entering the arm-ahead window, the 30-minute re-send, and retries
    // of DELETEs that failed (also while off; nothing is sent when none are left).
    this.registerInterval(window.setInterval(() => {
      if (this._ntfyReady) void this.ntfy.sync();
    }, 600000));
  }

  /**
   * After the ntfy settings change: arm with the new ones, cancelling what
   * was armed on an old server or topic, or undo everything when switched off.
   */
  phoneRemindersChanged(): void {
    if (this._ntfyReady) void this.ntfy.settingsChanged();
  }

  private runNotifications(): void {
    scheduleNotifications(this.settings, this._notifiedToday, this.app,
      (id, date, lead) => this.ntfy.isPushed(id, date, lead));
  }

  private async loadDismissedRecurring(): Promise<void> {
    try {
      const data = (await this.loadData()) as Record<string, unknown> | null;
      this._dismissedRecurring = (data?._dismissedRecurring as Record<string, string>) || {};
      this._externalSeen = (data?._externalSeen as ExternalSeenMap) || {};
    } catch {
      this._dismissedRecurring = {};
      this._externalSeen = {};
    }
    const today = todayStr();
    for (const key of Object.keys(this._dismissedRecurring)) {
      if (this._dismissedRecurring[key] !== today) delete this._dismissedRecurring[key];
    }
  }

  private async saveDismissedRecurring(): Promise<void> {
    const data = ((await this.loadData()) as Record<string, unknown> | null) || {};
    data._dismissedRecurring = this._dismissedRecurring;
    await this.saveData(data);
  }

  private async saveExternalSeen(): Promise<void> {
    const data = ((await this.loadData()) as Record<string, unknown> | null) || {};
    data._externalSeen = this._externalSeen;
    await this.saveData(data);
  }

  async dismissRecurringTask(slug: string): Promise<void> {
    this._dismissedRecurring[slug] = todayStr();
    await this.saveDismissedRecurring();
  }

  // ── Settings ──
  async loadSettings(): Promise<void> {
    const saved = (await this.loadData()) as Record<string, unknown> | null;
    this.settings = Object.assign(
      {},
      JSON.parse(JSON.stringify(DEFAULT_SETTINGS)) as CockpitBoardSettings,
      saved,
    );
    delete (this.settings as unknown as Record<string, unknown>)._dismissedRecurring;
    delete (this.settings as unknown as Record<string, unknown>)._externalSeen;

    if (!this.settings.columns || this.settings.columns.length === 0) {
      this.settings.columns = JSON.parse(JSON.stringify(DEFAULT_COLUMNS)) as CockpitBoardSettings["columns"];
    }
    if (!Array.isArray(this.settings.externalCalendars)) {
      this.settings.externalCalendars = [];
    }
    for (const src of this.settings.externalCalendars) {
      if (!src.id) src.id = `ext-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
      if (typeof src.enabled !== "boolean") src.enabled = true;
      if (typeof src.url !== "string") src.url = "";
      if (typeof src.filePath !== "string") src.filePath = "";
      if (typeof src.label !== "string") src.label = "";
      if (typeof src.project !== "string") src.project = "";
      if (typeof src.timeZone !== "string") src.timeZone = "";
      if (src.onDisappear !== "done" && src.onDisappear !== "delete") src.onDisappear = "keep";
      if (typeof src.name !== "string") src.name = "";
      if (typeof src.daysBack !== "number" || isNaN(src.daysBack)) src.daysBack = 7;
      if (typeof src.daysAhead !== "number" || isNaN(src.daysAhead)) src.daysAhead = 60;
    }
    const defaults = DEFAULT_SETTINGS;
    this.settings.agentLocal = { ...defaults.agentLocal, ...(this.settings.agentLocal || {}) };
    if (!Array.isArray(this.settings.agentProfiles) || this.settings.agentProfiles.length === 0) {
      this.settings.agentProfiles = JSON.parse(JSON.stringify(defaults.agentProfiles)) as CockpitBoardSettings["agentProfiles"];
    }
    if (!this.settings.machineOverrides || typeof this.settings.machineOverrides !== "object") this.settings.machineOverrides = {};
    if (!Array.isArray(this.settings.manualMachines)) this.settings.manualMachines = [];
    if (typeof this.settings.externalSyncIntervalMinutes !== "number" ||
      isNaN(this.settings.externalSyncIntervalMinutes)) {
      this.settings.externalSyncIntervalMinutes = 60;
    }
  }

  /** Re-render the open board (e.g. after a setting that changes its header). */
  refreshBoard(): void {
    const leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE)[0];
    if (leaf?.view) void (leaf.view as CockpitBoardView).render();
  }

  async saveSettings(): Promise<void> {
    const data = ((await this.loadData()) as Record<string, unknown> | null) || {};
    const dismissed = data._dismissedRecurring as Record<string, string> | undefined;
    const externalSeen = data._externalSeen as ExternalSeenMap | undefined;
    const toSave = { ...this.settings } as Record<string, unknown>;
    if (dismissed) toSave._dismissedRecurring = dismissed;
    if (externalSeen) toSave._externalSeen = externalSeen;
    await this.saveData(toSave);
  }

  async activateView(): Promise<void> {
    const existing = this.app.workspace.getLeavesOfType(VIEW_TYPE)[0];
    if (existing) {
      void this.app.workspace.revealLeaf(existing);
      return;
    }
    await this.app.workspace.getLeaf("tab").setViewState({ type: VIEW_TYPE, state: {} });
  }
  /** Shared entry point for commands and the obsidian://cockpit-board deep link. */
  async openFromUri(view?: string): Promise<void> {
    const normalized = (view || "board").toLowerCase();
    await this.activateView();
    const leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE)[0];
    const boardView = leaf?.view as CockpitBoardView | undefined;
    if (!boardView) return;
    if (normalized === "calendar") {
      boardView.showCalendar = true;
      boardView.showArchive = false;
    } else if (normalized === "archive") {
      boardView.showArchive = true;
      boardView.showCalendar = false;
    } else {
      boardView.showArchive = false;
      boardView.showCalendar = false;
    }
    await boardView.render();
  }

  /**
   * File a task without opening the board UI:
   * obsidian://cockpit-board?vault=MyVault&quickadd=Buy+milk&due=today&time=18:00
   *
   * Params: quickadd (title, required), due (today|tomorrow|YYYY-MM-DD),
   * time (HH:MM), project, labels (comma-separated),
   * open (board|calendar|archive|none, default none).
   */
  async quickAddFromUri(params: ObsidianProtocolData): Promise<void> {
    const str = (key: string): string =>
      typeof params[key] === "string" ? (params[key]).trim() : "";
    const title = str("quickadd");
    if (!title) {
      new Notice("Quick-add needs a title, for example &quickadd=buy milk");
      await this.openFromUri(str("view") || "board");
      return;
    }
    if (!this.settings.folder) {
      new Notice("Set a tasks folder in settings first.");
      return;
    }
    const due = resolveQuickDue(str("due"));
    const timeRaw = str("time");
    const time = /^\d{1,2}:\d{2}$/.test(timeRaw) ? timeRaw : "";
    const project = str("project");
    const labels = str("labels").split(",").map((l) => l.trim()).filter(Boolean);
    const labelsYaml = labels.length
      ? `[${labels.map((l) => JSON.stringify(l)).join(", ")}]`
      : "[]";

    const slugBase = title.toLowerCase().replace(/[^a-z0-9\s-]/g, "").replace(/\s+/g, "-").slice(0, 60) || "quick-task";
    let path = `${this.settings.folder}/${slugBase}.md`;
    let i = 1;
    while (this.app.vault.getAbstractFileByPath(path)) {
      path = `${this.settings.folder}/${slugBase}-${i}.md`;
      i++;
    }

    const file = await this.app.vault.create(path,
      `---\ntitle: "${title.replace(/"/g, '\\"')}"\nstatus: scheduled\ndue: ${due}\ntime: ${time}\ncompleted:\nproject: "${project.replace(/"/g, '\\"')}"\nlabels: ${labelsYaml}\ncreated: ${todayStr()}\nsource: quickadd\n---\n\n# ${title}\n`);
    await ensureCardId(this.app, this.settings, file);

    const when = [due, time].filter(Boolean).join(" ");
    new Notice(`⚡ Added: ${title}${when ? ` (${when})` : ""}`, 4000);

    const open = (str("open") || "none").toLowerCase();
    if (open === "calendar" || open === "archive" || open === "board") {
      await this.openFromUri(open);
    }
  }
}

/** today|tomorrow|YYYY-MM-DD → YYYY-MM-DD, anything else → "". */
function resolveQuickDue(raw: string): string {
  const v = raw.trim().toLowerCase();
  if (v === "today") return todayStr();
  if (v === "tomorrow") return formatDateLocal(getTomorrow());
  if (/^\d{4}-\d{2}-\d{2}$/.test(v) && parseDate(v)) return v;
  return "";
}
