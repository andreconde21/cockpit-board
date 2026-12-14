import {
  ItemView, WorkspaceLeaf, TFile, TFolder, Menu, Modal,
  MarkdownRenderer, Notice, Platform, setIcon,
} from "obsidian";
import type { CardData, CardFrontmatter, ColumnConfig, CockpitBoardSettings } from "./types";
import { VIEW_TYPE } from "./constants";
import { CockpitCard } from "./CockpitCard";
import { getDropUpdates } from "./rule-engine";
import { todayStr, getToday, getTomorrow, parseDate, formatDateLocal } from "./ui/dom-helpers";
import { createColumn, type ColumnRendererContext } from "./ui/column-renderer";
import {
  toggleSelectCard, selectRange, clearSelection,
  updateSelectionBar, showBulkMenu, bulkMarkDone, bulkDelete, type SelectionContext,
} from "./ui/selection-manager";
import { ChecklistEditorModal } from "./ui/checklist-editor";
import { BulkDateTimePickerModal, DateTimePickerModal } from "./ui/date-time-picker";
import { renderCalendarView, hideYearTooltip, type CalendarViewContext } from "./calendar/CalendarView";
import { renderArchiveSearch, loadArchiveCardsForRange, type ArchiveContext } from "./archive/ArchiveSearch";
import type CockpitBoardPlugin from "./CockpitBoardPlugin";
import { getMarkdownFiles, isInFolder } from "./vault-helpers";
import { nextDerivedPath, type DerivedSuffix } from "./card-naming";
import { ensureCardId, resetCopiedId } from "./agent/card-id";
import { RouterPanel } from "./router/RouterPanel";

export class CockpitBoardView extends ItemView {
  plugin: CockpitBoardPlugin;
  draggedCard: CardData | null = null;
  draggedEl: HTMLElement | null = null;
  refreshTimer: number | null = null;
  focusMode = false;
  selectedCards = new Map<string, { card: CardData; el: HTMLElement }>();
  lastSelectedCard: { card: CardData; el: HTMLElement } | null = null;
  isMobile: boolean;
  activeColumnIndex = 0;
  private _mobileDefaultApplied = false;
  showArchive = false;
  showCalendar = false;
  showRouter = false;
  private router: RouterPanel | null = null;
  calendarMode: "week" | "month" | "year" = "week";
  calendarDate = new Date();
  allCards: CardData[] | null = null;
  activeFilters: Set<string> = new Set();
  private _pauseRefreshCount = 0;
  get pauseRefresh(): boolean { return this._pauseRefreshCount > 0; }
  set pauseRefresh(v: boolean) {
    if (v) this._pauseRefreshCount++;
    else this._pauseRefreshCount = Math.max(0, this._pauseRefreshCount - 1);
  }
  _bulkOperating = false;
  ctrlHeld = false;
  private _boardScrollLeft = 0;
  private _columnScrollTops: Record<string, number> = {};

  constructor(leaf: WorkspaceLeaf, plugin: CockpitBoardPlugin) {
    super(leaf);
    this.plugin = plugin;
    this.isMobile = Platform?.isMobile || false;
  }

  getViewType(): string { return VIEW_TYPE; }
  getDisplayText(): string { return "Cockpit board"; }
  getIcon(): string { return "layout-grid"; }

  get columns(): ColumnConfig[] { return this.plugin.settings.columns; }
  get settings(): CockpitBoardSettings { return this.plugin.settings; }

  async onOpen(): Promise<void> {
    this.containerEl.addClass("cockpit-board-container");
    await this.render();
    // Router view: refresh every 30 s while it is on screen.
    this.registerInterval(window.setInterval(() => {
      if (this.showRouter && this.router?.mounted && this.containerEl.isShown()) void this.router.refresh();
    }, 30000));
    // Only changes under the tasks or archive folder can alter the board;
    // a re-render reads every card file, so edits elsewhere in the vault
    // must not trigger one.
    this.registerEvent(this.app.vault.on("create", (f) => this.refreshIfRelevant(f.path)));
    this.registerEvent(this.app.vault.on("delete", (f) => this.refreshIfRelevant(f.path)));
    this.registerEvent(this.app.vault.on("rename", (f, oldPath) => this.refreshIfRelevant(f.path, oldPath)));
    this.registerEvent(this.app.metadataCache.on("changed", (f) => this.refreshIfRelevant(f.path)));

    // Track Ctrl key state for Ctrl+drag date override
    this.registerDomEvent(activeDocument, "keydown", (e: KeyboardEvent) => {
      if (e.key === "Control") {
        this.ctrlHeld = true;
        this.showCtrlBar();
      }
    });
    this.registerDomEvent(activeDocument, "keyup", (e: KeyboardEvent) => {
      if (e.key === "Control") {
        this.ctrlHeld = false;
        this.hideCtrlBar();
      }
    });
    // Reset on window blur — but NOT during drag (drag can cause brief blur)
    this.registerDomEvent(window, "blur", () => {
      // Delay reset to avoid false reset during drag-and-drop
      window.setTimeout(() => {
        if (!activeDocument.hasFocus()) {
          this.ctrlHeld = false;
          this.hideCtrlBar();
        }
      }, 100);
    });

    this.registerDomEvent(activeDocument, "keydown", (e: KeyboardEvent) => {
      // The listener is document-wide; only act while this board is the
      // active view, otherwise "d" in a reading pane marks cards done.
      if (this.app.workspace.getActiveViewOfType(CockpitBoardView) !== this) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const target = e.target as HTMLElement;
      if (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable) return;
      if (e.key === "Escape") { this.clearSelection(); return; }
      if (e.key === "f" || e.key === "F") {
        if (this.selectedCards.size === 0) {
          e.preventDefault();
          this.focusMode = !this.focusMode;
          void this.render();
          this.toast(this.focusMode ? "Focus mode: Today + In Progress" : "Focus mode off");
          return;
        }
      }
      if (e.key === "n" || e.key === "N") {
        e.preventDefault();
        void this.promptForTitle("New task").then(title => { if (title) void this.createCardInColumn(title, this.columns[0]); });
        return;
      }
      if (this.selectedCards.size === 0) return;
      if (e.key === "d" || e.key === "D") {
        e.preventDefault();
        void this.bulkMarkDone();
      } else if (e.key === "t" || e.key === "T") {
        e.preventDefault();
        this.pauseRefresh = true;
        void (async () => {
          for (const { card } of Array.from(this.selectedCards.values())) {
            await this.updateCardProperty(card.file, { status: "scheduled", due: todayStr() });
          }
          this.pauseRefresh = false;
          this.clearSelection();
          void this.render();
        })();
      } else if (e.key === "Delete" || e.key === "Backspace") {
        e.preventDefault();
        this.bulkDelete();
      }
    });
  }

  private refreshIfRelevant(...paths: string[]): void {
    const { folder, archiveFolder } = this.settings;
    if (paths.some(p => isInFolder(p, folder) || isInFolder(p, archiveFolder))) this.debouncedRefresh();
  }

  onClose(): Promise<void> {
    hideYearTooltip();
    return Promise.resolve();
  }

  debouncedRefresh(): void {
    if (this.pauseRefresh) return;
    if (this.refreshTimer) window.clearTimeout(this.refreshTimer);
    this.refreshTimer = window.setTimeout(() => {
      if (this.pauseRefresh) return;
      void this.render();
    }, 500);
  }

  async loadCards(): Promise<CardData[]> {
    if (!this.settings.folder) return [];
    const folder = this.app.vault.getAbstractFileByPath(this.settings.folder);
    if (!folder || !(folder instanceof TFolder)) return [];
    const cards: CardData[] = [];
    for (const file of getMarkdownFiles(folder)) {
      const fm = (this.app.metadataCache.getFileCache(file)?.frontmatter) || {};
      const content = await this.app.vault.cachedRead(file);
      cards.push(new CockpitCard(file, fm, content, this.columns));
    }
    cards.sort((a, b) => {
      if (a.due && b.due) return a.due.localeCompare(b.due);
      if (a.due) return -1;
      if (b.due) return 1;
      return a.displayTitle.localeCompare(b.displayTitle);
    });
    return cards;
  }

  groupByColumn(cards: CardData[]): Map<string, CardData[]> {
    const groups = new Map<string, CardData[]>();
    for (const col of this.columns) groups.set(col.id, []);
    for (const card of cards) {
      if (!groups.has(card.column)) groups.set(card.column, []);
      groups.get(card.column)!.push(card);
    }

    const useOrder = this.settings.enableCustomOrder;

    for (const col of this.columns) {
      const arr = groups.get(col.id);
      if (!arr) continue;
      const isDone = col.rule?.includes("status:done");
      const isDateColumn = col.rule === "date:future" || col.rule === "date:today" || col.rule === "date:tomorrow";

      if (isDateColumn) {
        arr.sort((a, b) => {
          const dateComp = (a.due || "9").localeCompare(b.due || "9");
          if (dateComp !== 0) return dateComp;
          if (useOrder) {
            if (a.order != null && b.order != null) {
              const orderComp = a.order - b.order;
              if (orderComp !== 0) return orderComp;
            } else if (a.order != null) return -1;
            else if (b.order != null) return 1;
          }
          // Same day: chronological by time (all-day cards first), then title.
          const timeComp = (a.time || "").localeCompare(b.time || "");
          if (timeComp !== 0) return timeComp;
          return a.displayTitle.localeCompare(b.displayTitle);
        });
      } else if (useOrder) {
        arr.sort((a, b) => {
          if (a.order != null && b.order != null) return a.order - b.order;
          if (a.order != null) return -1;
          if (b.order != null) return 1;
          if (isDone) return (b.completed || "").localeCompare(a.completed || "");
          if (a.due && b.due) {
            const dateComp = a.due.localeCompare(b.due);
            if (dateComp !== 0) return dateComp;
            const timeComp = (a.time || "").localeCompare(b.time || "");
            if (timeComp !== 0) return timeComp;
          }
          if (a.due) return -1;
          if (b.due) return 1;
          return a.displayTitle.localeCompare(b.displayTitle);
        });
      } else if (isDone) {
        arr.sort((a, b) => (b.completed || "").localeCompare(a.completed || ""));
      }
    }
    return groups;
  }

  toast(msg: string): void { new Notice(msg, 2500); }

  async render(): Promise<void> {
    const contentEl = this.containerEl.children[1] as HTMLElement;
    const existingBoard = contentEl.querySelector<HTMLElement>(".cockpit-board");
    // Only update stored scroll if a board exists — otherwise a concurrent
    // render already emptied it and the stored values are still authoritative.
    if (existingBoard) {
      this._boardScrollLeft = existingBoard.scrollLeft;
      contentEl.querySelectorAll(".cockpit-column-cards").forEach(col => {
        const colId = (col.closest(".cockpit-column") as HTMLElement)?.dataset?.columnId;
        if (colId) this._columnScrollTops[colId] = (col as HTMLElement).scrollTop;
      });
    }

    contentEl.empty();
    contentEl.addClass("cockpit-board-content");

    // First-run: show setup prompt if folder not configured
    if (!this.settings.folder) {
      const welcome = contentEl.createDiv({ cls: "cockpit-welcome" });
      welcome.createEl("h2", { text: "Welcome to cockpit board!" });
      welcome.createEl("p", { text: "Set your tasks folder in settings to get started." });
      welcome.createEl("p", { text: "Go to settings \u2192 cockpit board \u2192 tasks folder" });
      return;
    }

    const cards = await this.loadCards();
    this.allCards = cards;
    const groups = this.groupByColumn(cards);

    // Header
    const header = contentEl.createDiv({ cls: "cockpit-board-header" });
    header.createEl("h2", { text: "Cockpit board" });

    const searchWrap = header.createDiv({ cls: "cockpit-search-wrap" });
    const searchInput = searchWrap.createEl("input", { type: "text", placeholder: "Search cards...", cls: "cockpit-search" });

    // Label filter dropdown — collect labels from actual cards
    const filterBtn = searchWrap.createEl("button", { cls: "cockpit-filter-dropdown-btn" });
    filterBtn.textContent = this.activeFilters.size > 0 ? `Labels (${this.activeFilters.size})` : "Labels";
    if (this.activeFilters.size > 0) filterBtn.classList.add("cockpit-filter-has-active");
    filterBtn.addEventListener("click", (e) => {
      const menu = new Menu();
      const allLabels = this.collectAllLabels(cards);
      for (const label of Array.from(allLabels)) {
        const active = this.activeFilters.has(label);
        menu.addItem((i) => i.setTitle(`${active ? "\u2713 " : "  "}${label}`)
          .onClick(() => {
            if (active) this.activeFilters.delete(label);
            else this.activeFilters.add(label);
            this.applyFilters(contentEl);
            filterBtn.textContent = this.activeFilters.size > 0 ? `Labels (${this.activeFilters.size})` : "Labels";
            filterBtn.classList.toggle("cockpit-filter-has-active", this.activeFilters.size > 0);
          }));
      }
      if (this.activeFilters.size > 0) {
        menu.addSeparator();
        menu.addItem((i) => i.setTitle("Clear all filters").onClick(() => {
          this.activeFilters.clear();
          this.applyFilters(contentEl);
          filterBtn.textContent = "Labels";
          filterBtn.classList.remove("cockpit-filter-has-active");
        }));
      }
      menu.showAtMouseEvent(e);
    });

    searchInput.addEventListener("input", () => this.applyFilters(contentEl));

    // Archive toggle
    if (this.settings.archiveFolder) {
      const archiveBtn = header.createEl("button", {
        cls: `clickable-icon cockpit-archive-btn ${this.showArchive ? "cockpit-archive-active" : ""}`,
        attr: { "aria-label": "Archive" },
      });
      archiveBtn.textContent = this.showArchive ? "\uD83D\uDCCB Board" : "\uD83D\uDCCB Archive";
      archiveBtn.addEventListener("click", () => {
        this.showArchive = !this.showArchive;
        this.showCalendar = false;
        this.showRouter = false;
        void this.render();
      });
    }

    // Calendar toggle
    const calBtn = header.createEl("button", {
      cls: `clickable-icon cockpit-archive-btn ${this.showCalendar ? "cockpit-archive-active" : ""}`,
      attr: { "aria-label": "Calendar" },
    });
    calBtn.textContent = this.showCalendar ? "\uD83D\uDCC5 Board" : "\uD83D\uDCC5 Calendar";
    calBtn.addEventListener("click", () => {
      this.showCalendar = !this.showCalendar;
      this.showArchive = false;
      this.showRouter = false;
      void this.render();
    });

    // Router toggle (desktop, opt-in): inbound-router status and switches
    const routerOn = this.routerAvailable();
    if (!routerOn) this.showRouter = false;
    if (routerOn) {
      const routerBtn = header.createEl("button", {
        cls: `clickable-icon cockpit-archive-btn ${this.showRouter ? "cockpit-archive-active" : ""}`,
        attr: { "aria-label": "Router" },
      });
      routerBtn.textContent = this.showRouter ? "\uD83D\uDCE5 Board" : "\uD83D\uDCE5 Router";
      routerBtn.addEventListener("click", () => {
        this.showRouter = !this.showRouter;
        this.showArchive = false;
        this.showCalendar = false;
        void this.render();
      });
    }

    // Refresh button — using Obsidian setIcon (no innerHTML)
    const refreshBtn = header.createEl("button", { cls: "clickable-icon", attr: { "aria-label": "Refresh" } });
    setIcon(refreshBtn, "refresh-cw");
    refreshBtn.addEventListener("click", () => {
      if (this.showRouter) void this.getRouter().refresh();
      void this.render();
    });

    // Focus mode toggle
    const focusBtn = header.createEl("button", {
      cls: `clickable-icon cockpit-focus-btn ${this.focusMode ? "cockpit-focus-active" : ""}`,
      attr: { "aria-label": "Focus mode" },
    });
    focusBtn.textContent = this.focusMode ? "\uD83D\uDC41 Focus" : "\u25CE Focus";
    focusBtn.addEventListener("click", () => {
      this.focusMode = !this.focusMode;
      void this.render();
      this.toast(this.focusMode ? "Focus mode: Today + In Progress" : "Focus mode off");
    });

    this.router?.unmount();
    if (this.showRouter) {
      this.getRouter().mount(contentEl);
      return;
    }

    if (this.showArchive) {
      renderArchiveSearch(contentEl, this.getArchiveContext());
      return;
    }

    if (this.showCalendar) {
      await renderCalendarView(contentEl, cards, this.getCalendarContext());
      return;
    }

    const today = getToday();
    const overdueCount = cards.filter(c => {
      if (c.rawStatus === "done") return false;
      const due = parseDate(c.due);
      return due !== null && due < today;
    }).length;

    if (this.isMobile) {
      this.renderMobile(contentEl, groups, overdueCount);
    } else {
      const focusCols = new Set(["today", "in-progress"]);
      const board = contentEl.createDiv({ cls: `cockpit-board ${this.focusMode ? "cockpit-board-focus" : ""}` });
      const ctx = this.getColumnRendererContext();
      for (const col of this.columns) {
        if (this.focusMode && !focusCols.has(col.id)) continue;
        board.appendChild(createColumn(col, groups.get(col.id) || [], overdueCount, ctx));
      }
      const addColBtn = board.createDiv({ cls: "cockpit-add-column" });
      addColBtn.textContent = "+ add list";
      addColBtn.addEventListener("click", () => {
        void (async () => {
          const name = await this.promptForTitle("New list name");
          if (!name) return;
          const id = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 30);
          this.plugin.settings.columns.push({ id, label: name, color: "#778CA3", rule: null });
          await this.plugin.saveSettings();
          void this.render();
        })();
      });
    }

    const newBoard = contentEl.querySelector<HTMLElement>(".cockpit-board");
    if (newBoard) newBoard.scrollLeft = this._boardScrollLeft;
    contentEl.querySelectorAll(".cockpit-column-cards").forEach(col => {
      const colId = (col.closest(".cockpit-column") as HTMLElement)?.dataset?.columnId;
      if (colId && this._columnScrollTops[colId]) (col as HTMLElement).scrollTop = this._columnScrollTops[colId];
    });
  }

  // ── Mobile rendering ──
  private renderMobile(contentEl: HTMLElement, groups: Map<string, CardData[]>, overdueCount: number): void {
    if (!this._mobileDefaultApplied && this.settings.mobileDefaultColumn) {
      const defIdx = this.columns.findIndex(c => c.id === this.settings.mobileDefaultColumn);
      if (defIdx >= 0) this.activeColumnIndex = defIdx;
      this._mobileDefaultApplied = true;
    }

    if (this.activeColumnIndex < 0 || this.activeColumnIndex >= this.columns.length) {
      this.activeColumnIndex = 0;
    }

    const tabs = contentEl.createDiv({ cls: "cockpit-mobile-tabs" });
    this.columns.forEach((col, idx) => {
      const count = (groups.get(col.id) || []).length;
      const tab = tabs.createDiv({ cls: "cockpit-mobile-tab" });
      tab.style.setProperty("--column-color", col.color);
      // Build tab content with DOM API (no innerHTML)
      tab.createSpan({ text: col.label });
      tab.createSpan({ text: String(count), cls: "cockpit-mobile-tab-count" });
      if (idx === this.activeColumnIndex) tab.classList.add("cockpit-mobile-tab-active");
      tab.addEventListener("click", () => {
        this.activeColumnIndex = idx;
        this.renderMobileColumn(area, groups, overdueCount);
        tabs.querySelectorAll(".cockpit-mobile-tab").forEach((t, i) => {
          t.classList.toggle("cockpit-mobile-tab-active", i === idx);
        });
        tab.scrollIntoView({ behavior: "smooth", inline: "center", block: "nearest" });
      });
    });

    window.setTimeout(() => {
      const activeTab = tabs.children[this.activeColumnIndex] as HTMLElement;
      if (activeTab) activeTab.scrollIntoView({ inline: "center", block: "nearest" });
    }, 50);

    const area = contentEl.createDiv({ cls: "cockpit-mobile-column-area" });
    this.renderMobileColumn(area, groups, overdueCount);

    // Swipe gesture — fixed touchend bug: use callback parameter
    let startX = 0, startY = 0, isDragging = false;
    area.addEventListener("touchstart", (e) => {
      startX = e.touches[0].clientX;
      startY = e.touches[0].clientY;
      isDragging = false;
    }, { passive: true });
    area.addEventListener("touchmove", (e) => {
      const dx = e.touches[0].clientX - startX;
      const dy = e.touches[0].clientY - startY;
      if (!isDragging && Math.abs(dx) > 30 && Math.abs(dx) > Math.abs(dy) * 2) isDragging = true;
    }, { passive: true });
    area.addEventListener("touchend", (e) => {
      if (!isDragging) return;
      const dx = startX - (e.changedTouches?.[0]?.clientX || startX);
      if (dx > 50) {
        this.activeColumnIndex = Math.min(this.columns.length - 1, this.activeColumnIndex + 1);
      } else if (dx < -50) {
        this.activeColumnIndex = Math.max(0, this.activeColumnIndex - 1);
      } else return;
      this.renderMobileColumn(area, groups, overdueCount);
      tabs.querySelectorAll(".cockpit-mobile-tab").forEach((t, i) => {
        t.classList.toggle("cockpit-mobile-tab-active", i === this.activeColumnIndex);
      });
      const activeTab = tabs.children[this.activeColumnIndex] as HTMLElement;
      if (activeTab) activeTab.scrollIntoView({ behavior: "smooth", inline: "center", block: "nearest" });
    });
  }

  private renderMobileColumn(area: HTMLElement, groups: Map<string, CardData[]>, overdueCount: number): void {
    area.empty();
    const col = this.columns[this.activeColumnIndex];
    if (!col) return;
    const ctx = this.getColumnRendererContext();
    const colEl = createColumn(col, groups.get(col.id) || [], overdueCount, ctx);
    area.appendChild(colEl);
  }

  // ── Ctrl+drag indicator ──
  private _ctrlBar: HTMLElement | null = null;

  private showCtrlBar(): void {
    if (this._ctrlBar) return;
    this._ctrlBar = this.containerEl.createDiv({ cls: "cockpit-ctrl-bar" });
    this._ctrlBar.textContent = "\u2328 Ctrl held \u2014 click to multi-select \u00b7 drop will override date to match column";
  }

  private hideCtrlBar(): void {
    if (this._ctrlBar) {
      this._ctrlBar.remove();
      this._ctrlBar = null;
    }
  }

  // ── Filtering ──
  private collectAllLabels(cards: CardData[]): string[] {
    const labels = new Set<string>();
    for (const c of cards) c.labels.forEach(l => labels.add(l));
    for (const l of Object.keys(this.settings.labelColors)) labels.add(l);
    return Array.from(labels).sort();
  }

  applyFilters(contentEl: HTMLElement): void {
    const searchInput = contentEl.querySelector<HTMLInputElement>(".cockpit-search");
    const q = searchInput ? searchInput.value.toLowerCase() : "";
    Array.from(contentEl.querySelectorAll(".cockpit-card")).forEach(c => {
      const el = c as HTMLElement;
      const textMatch = !q || (el.textContent || "").toLowerCase().includes(q);
      const labelMatch = this.activeFilters.size === 0 || Array.from(this.activeFilters).some(f => (el.dataset.labels || "").includes(f));
      el.classList.toggle("cockpit-card-hidden", !(textMatch && labelMatch));
    });
  }

  // ── Selection delegates ──
  toggleSelectCard(card: CardData, el: HTMLElement): void { toggleSelectCard(card, el, this.getSelectionContext()); }
  selectRange(card: CardData, el: HTMLElement): void { selectRange(card, el, this.getSelectionContext()); }
  clearSelection(): void { clearSelection(this.getSelectionContext()); }
  updateSelectionBar(): void { updateSelectionBar(this.getSelectionContext()); }
  showBulkMenu(e: MouseEvent): void { showBulkMenu(e, this.getSelectionContext()); }

  // ── Actions ──
  async handleDrop(card: CardData, targetCol: ColumnConfig, neighborCard?: CardData, forceDate = false, skipRender = false): Promise<void> {
    if (card.column === targetCol.id) return;
    const updates = getDropUpdates(targetCol, card, this.settings, forceDate);

    // If a date column drop didn't set a date (e.g. Scheduled with no existing date), infer one
    const isDateCol = targetCol.rule === "date:future" || targetCol.rule === "date:today" || targetCol.rule === "date:tomorrow";
    if (isDateCol && !("due" in updates)) {
      if (neighborCard?.due) {
        updates.due = neighborCard.due;
      } else {
        const colCards = (this.allCards || []).filter(c => c.column === targetCol.id && c.due);
        if (colCards.length > 0) {
          colCards.sort((a, b) => a.due.localeCompare(b.due));
          updates.due = colCards[0].due;
        } else if (targetCol.rule === "date:today") {
          updates.due = todayStr();
        } else {
          updates.due = formatDateLocal(getTomorrow());
        }
      }
    }

    this.pauseRefresh = true;
    try {
      // Single atomic processFrontMatter rather than vault.modify +
      // applyFrontmatterUpdates. Obsidian guarantees the metadata cache is
      // in sync with the file after processFrontMatter resolves — the raw
      // regex-and-modify path didn't, so a subsequent render could see the
      // cache mid-update and fall through to the no-date Backlog rule.
      await this.app.fileManager.processFrontMatter(card.file, (fm: CardFrontmatter) => {
        if ("status" in updates) fm.status = updates.status;
        if ("due" in updates) fm.due = updates.due;
        if ("time" in updates) fm.time = updates.time;
        if ("completed" in updates) fm.completed = updates.completed;
        if (updates._addLabel) {
          const labels = Array.isArray(fm.labels) ? fm.labels : [];
          if (!labels.includes(updates._addLabel)) fm.labels = [...labels, updates._addLabel];
        }
        if (updates._removeLabel) {
          fm.labels = (Array.isArray(fm.labels) ? fm.labels : []).filter((l) => l !== updates._removeLabel);
        }
        // Stale order from the source column has no meaning in the new one.
        delete fm.order;
      });
      if (!this._bulkOperating && !skipRender) {
        this.toast(`Moved to ${targetCol.label || targetCol.id}`);
        void this.render();
      }
    } catch (e: unknown) {
      console.error("Cockpit Board:", e);
      new Notice("Error moving card");
    } finally {
      window.setTimeout(() => { this.pauseRefresh = false; }, 800);
    }
  }

  async persistColumnOrder(colId: string): Promise<void> {
    this.pauseRefresh = true;
    try {
      // Delay to let Obsidian's file cache catch up after vault.modify writes
      await new Promise(r => window.setTimeout(r, 300));
      const colEl = this.containerEl.querySelector(`.cockpit-column[data-column-id="${colId}"]`);
      if (!colEl) return;
      const cardEls = Array.from(colEl.querySelectorAll(".cockpit-card[data-path]"));
      let order = 1;
      for (const cardEl of cardEls) {
        const path = (cardEl as HTMLElement).dataset.path;
        const file = this.app.vault.getAbstractFileByPath(path || "");
        if (file instanceof TFile) {
          await this.app.fileManager.processFrontMatter(file, (fm: CardFrontmatter) => { fm.order = order; });
          order++;
        }
      }
    } finally {
      window.setTimeout(() => { this.pauseRefresh = false; }, 2000);
    }
  }

  async sortColumn(colId: string, sortFn: (a: CardData, b: CardData) => number): Promise<void> {
    this.pauseRefresh = true;
    try {
      const cards = (await this.loadCards()).filter(c => c.column === colId);
      cards.sort(sortFn);
      let order = 1;
      for (const card of cards) {
        await this.app.fileManager.processFrontMatter(card.file, (fm: CardFrontmatter) => { fm.order = order; });
        order++;
      }
    } finally {
      this.pauseRefresh = false;
      void this.render();
    }
  }

  async clearColumnOrder(colId: string): Promise<void> {
    this.pauseRefresh = true;
    try {
      const cards = (await this.loadCards()).filter(c => c.column === colId);
      for (const card of cards) {
        if (card.order != null) {
          await this.app.fileManager.processFrontMatter(card.file, (fm: CardFrontmatter) => { delete fm.order; });
        }
      }
    } finally {
      this.pauseRefresh = false;
      void this.render();
    }
  }

  async openCard(card: { file: TFile; displayTitle: string }): Promise<void> {
    const mode = this.settings.cardOpenMode || "split";
    const file = card.file;
    if (mode === "sidebar") {
      const leaf = this.app.workspace.getRightLeaf(false);
      if (leaf) {
        await leaf.openFile(file);
        void this.app.workspace.revealLeaf(leaf);
      }
    } else if (mode === "modal") {
      const modal = new Modal(this.app);
      modal.titleEl.setText(card.displayTitle);
      modal.modalEl.addClass("cockpit-card-modal");
      const content = await this.app.vault.read(file);
      const container = modal.contentEl.createDiv({ cls: "cockpit-card-modal-content" });
      await MarkdownRenderer.render(this.app, content, container, file.path, this);
      const actions = modal.contentEl.createDiv({ cls: "cockpit-card-modal-actions" });
      const copyBtn = actions.createEl("button", { text: "Copy...", cls: "cockpit-card-modal-copy" });
      copyBtn.addEventListener("click", (e) => {
        const menu = new Menu();
        this.plugin.cardActions.addCardItems(menu, file);
        menu.showAtMouseEvent(e);
      });
      if (this.plugin.cardActions.agentsEnabled()) {
        actions.createEl("button", { text: "Start agent" }).addEventListener("click", () => {
          modal.close();
          this.plugin.cardActions.openLaunchDialog(file);
        });
      }
      const editBtn = actions.createEl("button", { text: "Open in editor", cls: "mod-cta cockpit-card-modal-edit" });
      editBtn.addEventListener("click", () => {
        modal.close();
        void this.app.workspace.getLeaf("tab").openFile(file);
      });
      modal.open();
    } else {
      void this.app.workspace.getLeaf("split").openFile(file);
    }
  }

  openChecklistEditor(card: CardData): void {
    new ChecklistEditorModal(this.app, card, () => { void this.render(); }).open();
  }

  promptDateTime(card: CardData): void {
    new DateTimePickerModal(
      this.app, card,
      (file, props) => this.updateCardProperty(file, props),
      () => {},
    ).open();
  }

  promptBulkDateTime(): void {
    if (this.selectedCards.size === 0) return;
    new BulkDateTimePickerModal(this.app, this.selectedCards.size, async (updates) => {
      this.pauseRefresh = true;
      this._bulkOperating = true;
      try {
        const count = this.selectedCards.size;
        for (const { card } of Array.from(this.selectedCards.values())) {
          await this.updateCardProperty(card.file, updates);
        }
        this.toast(`Updated date & time on ${count} card(s)`);
      } finally {
        this._bulkOperating = false;
        this.pauseRefresh = false;
        this.clearSelection();
        void this.render();
      }
    }).open();
  }

  async updateCardProperty(file: TFile, props: CardFrontmatter): Promise<void> {
    try {
      await this.app.fileManager.processFrontMatter(file, (fm: CardFrontmatter) => {
        for (const [k, v] of Object.entries(props)) fm[k] = v;
      });
    } catch { new Notice("Error updating card"); }
  }

  // Path for a card derived from `card` (duplicate: "-copy-N", split:
  // "-cont-N"); see nextDerivedPath for how the name stays bounded. N skips
  // basenames used anywhere in the vault, not just this folder: done cards
  // move to dated archive folders, where a reused name would block
  // auto-archive and make [[links]] ambiguous. Compared case-insensitively
  // because mobile, macOS and Windows filesystems are.
  private derivedCardPath(card: CardData, suffix: DerivedSuffix): string {
    const taken = new Set(this.app.vault.getMarkdownFiles().map((f) => f.basename.toLowerCase()));
    return nextDerivedPath(card.file.path, suffix, (path, basename) =>
      taken.has(basename.toLowerCase()) || this.app.vault.getAbstractFileByPath(path) !== null);
  }

  async duplicateCard(card: CardData): Promise<void> {
    try {
      const content = await this.app.vault.read(card.file);
      const path = this.derivedCardPath(card, "copy");
      const newFile = await this.app.vault.create(path, content);
      // Reset status/completed but preserve everything else (labels, project, etc.)
      await this.app.fileManager.processFrontMatter(newFile, (fm: CardFrontmatter) => {
        fm.status = "scheduled";
        fm.completed = "";
        delete fm.order;
        resetCopiedId(this.app, this.settings, fm);
      });
    } catch (e: unknown) {
      console.error("Cockpit Board: duplicate failed", e);
      new Notice(`Error duplicating card: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  async splitAndCloseCard(card: CardData): Promise<void> {
    try {
      const content = await this.app.vault.read(card.file);
      const fmMatch = content.match(/^---\n([\s\S]*?)\n---/);
      const frontmatter = fmMatch ? fmMatch[0] : "";
      const body = fmMatch ? content.slice(fmMatch[0].length) : content;

      const bodyLines = body.split("\n");
      const newBodyLines: string[] = [];
      let i = 0;
      while (i < bodyLines.length) {
        if (bodyLines[i].match(/^## Checklist/)) {
          const heading = bodyLines[i];
          const sectionLines: string[] = [];
          let hasUnchecked = false;
          let j = i + 1;
          while (j < bodyLines.length && !bodyLines[j].match(/^## /)) {
            if (bodyLines[j].match(/^- \[ \] /)) {
              hasUnchecked = true;
              sectionLines.push(bodyLines[j]);
            } else if (!bodyLines[j].match(/^- \[x\] /i)) {
              sectionLines.push(bodyLines[j]);
            }
            j++;
          }
          if (hasUnchecked) {
            newBodyLines.push(heading);
            newBodyLines.push(...sectionLines);
          }
          i = j;
        } else {
          if (!bodyLines[i].match(/^- \[x\] /i)) newBodyLines.push(bodyLines[i]);
          i++;
        }
      }

      // Mark original as done
      await this.app.fileManager.processFrontMatter(card.file, (fm: CardFrontmatter) => {
        fm.status = "done";
        fm.completed = todayStr();
        fm.order = 0;
      });

      // Create continuation with original frontmatter + unchecked items
      const origContent = await this.app.vault.read(card.file);
      const origFmMatch = origContent.match(/^---\n([\s\S]*?)\n---/);
      const origFmBlock = origFmMatch ? origFmMatch[0] : frontmatter;
      const newContent = origFmBlock + "\n" + newBodyLines.join("\n");
      const path = this.derivedCardPath(card, "cont");
      const newFile = await this.app.vault.create(path, newContent);
      // Reset status/completed but keep labels, project, etc.
      await this.app.fileManager.processFrontMatter(newFile, (fm: CardFrontmatter) => {
        fm.status = "pending";
        fm.completed = "";
        delete fm.order;
        resetCopiedId(this.app, this.settings, fm);
      });
      this.toast("Split: original \u2192 Done, new card with remaining items");
    } catch (e: unknown) {
      console.error("Cockpit Board: split failed", e);
      new Notice(`Error splitting card: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  promptForTitle(heading = "New task"): Promise<string | null> {
    return new Promise((resolve) => {
      const modal = new Modal(this.app);
      modal.titleEl.setText(heading);
      const input = modal.contentEl.createEl("input", { type: "text", placeholder: "Title...", cls: "cockpit-new-task-input" });
      let settled = false;
      const settle = (value: string | null) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter") { settle(input.value.trim() || null); modal.close(); }
        if (e.key === "Escape") { settle(null); modal.close(); }
      });
      modal.onOpen = () => input.focus();
      // Clicking outside the modal is a cancel, whatever was typed.
      modal.onClose = () => settle(null);
      modal.open();
    });
  }

  async createCardInColumn(title: string, col: ColumnConfig): Promise<void> {
    const updates = getDropUpdates(col, { due: "", labels: [] });
    const status = updates.status || "";
    const due = updates.due || "";
    const labels = updates._addLabel ? `["${updates._addLabel}"]` : "[]";

    const slug = title.toLowerCase().replace(/[^a-z0-9\s-]/g, "").replace(/\s+/g, "-").slice(0, 60);
    let path = `${this.settings.folder}/${slug}.md`;
    let i = 1;
    while (this.app.vault.getAbstractFileByPath(path)) { path = `${this.settings.folder}/${slug}-${i}.md`; i++; }

    const file = await this.app.vault.create(path, `---\ntitle: "${title.replace(/"/g, '\\"')}"\nstatus: ${status}\ndue: ${due}\ntime:\ncompleted:\nproject:\nlabels: ${labels}\ncreated: ${todayStr()}\nsource: manual\n---\n\n# ${title}\n`);
    await ensureCardId(this.app, this.settings, file);
  }

  private bulkMarkDone(): Promise<void> { return bulkMarkDone(this.getSelectionContext()); }
  private bulkDelete(): void { bulkDelete(this.getSelectionContext()); }

  // ── Context builders ──
  private getColumnRendererContext(): ColumnRendererContext {
    const thisView = (): CockpitBoardView => this;
    return {
      settings: this.settings,
      columns: this.columns,
      isMobile: this.isMobile,
      activeTimers: this.plugin.activeTimers,
      selectedCards: this.selectedCards,
      get lastSelectedCard() { return thisView().lastSelectedCard; },
      set lastSelectedCard(value) { thisView().lastSelectedCard = value; },
      allCards: this.allCards,
      get draggedCard() { return thisView().draggedCard; },
      set draggedCard(value) { thisView().draggedCard = value; },
      get draggedEl() { return thisView().draggedEl; },
      set draggedEl(value) { thisView().draggedEl = value; },
      get pauseRefresh() { return thisView().pauseRefresh; },
      set pauseRefresh(value) { thisView().pauseRefresh = value; },
      get _bulkOperating() { return thisView()._bulkOperating; },
      set _bulkOperating(value) { thisView()._bulkOperating = value; },
      openCard: (card: CardData) => { void this.openCard(card); },
      openChecklistEditor: (card: CardData) => this.openChecklistEditor(card),
      promptDateTime: (card: CardData) => this.promptDateTime(card),
      toggleSelectCard: (card: CardData, el: HTMLElement) => this.toggleSelectCard(card, el),
      selectRange: (card: CardData, el: HTMLElement) => this.selectRange(card, el),
      clearSelection: () => this.clearSelection(),
      showBulkMenu: (e: MouseEvent) => this.showBulkMenu(e),
      handleDrop: (card: CardData, col: ColumnConfig, neighbor?: CardData, forceDate?: boolean, skipRender?: boolean) => this.handleDrop(card, col, neighbor, forceDate, skipRender),
      isCtrlHeld: () => this.ctrlHeld,
      persistColumnOrder: (colId: string) => this.persistColumnOrder(colId),
      updateCardProperty: (file: TFile, props: CardFrontmatter) => this.updateCardProperty(file, props),
      duplicateCard: (card: CardData) => this.duplicateCard(card),
      splitAndCloseCard: (card: CardData) => this.splitAndCloseCard(card),
      toast: (msg: string) => this.toast(msg),
      render: () => this.render(),
      startPomodoro: (cardPath: string) => this.plugin.startPomodoro(cardPath),
      stopPomodoro: () => this.plugin.stopPomodoro(),
      isPomodoroActive: (cardPath: string) => this.plugin.pomodoro.isActiveFor(cardPath),
      getPomodoroTimeRemaining: () => this.plugin.pomodoro.formatTimeRemaining(),
      app: this.app,
      cardActions: this.plugin.cardActions,
      promptForTitle: (heading: string) => this.promptForTitle(heading),
      createCardInColumn: (title: string, col: ColumnConfig) => this.createCardInColumn(title, col),
      sortColumn: (colId: string, sortFn: (a: CardData, b: CardData) => number) => this.sortColumn(colId, sortFn),
      clearColumnOrder: (colId: string) => this.clearColumnOrder(colId),
      updateSelectionBar: () => this.updateSelectionBar(),
    };
  }

  private getSelectionContext(): SelectionContext {
    const thisView = (): CockpitBoardView => this;
    return {
      containerEl: this.containerEl,
      selectedCards: this.selectedCards,
      get lastSelectedCard() { return thisView().lastSelectedCard; },
      set lastSelectedCard(value) { thisView().lastSelectedCard = value; },
      allCards: this.allCards,
      columns: this.columns,
      settings: this.settings,
      get pauseRefresh() { return thisView().pauseRefresh; },
      set pauseRefresh(value) { thisView().pauseRefresh = value; },
      get _bulkOperating() { return thisView()._bulkOperating; },
      set _bulkOperating(value) { thisView()._bulkOperating = value; },
      handleDrop: (card, col) => this.handleDrop(card, col),
      updateCardProperty: (file, props) => this.updateCardProperty(file, props),
      toast: (msg) => this.toast(msg),
      render: () => this.render(),
      promptDateTime: (card) => this.promptDateTime(card),
      promptBulkDateTime: () => this.promptBulkDateTime(),
      app: this.app,
      cardActions: this.plugin.cardActions,
    };
  }

  private getCalendarContext(): CalendarViewContext {
    return {
      calendarDate: this.calendarDate,
      calendarMode: this.calendarMode,
      settings: this.settings,
      activeFilters: this.activeFilters,
      loadArchiveCardsForRange: (from, to) => Promise.resolve(loadArchiveCardsForRange(from, to, this.getArchiveContext())),
      openCard: (card) => { void this.openCard(card); },
      showCardMenu: (e, card) => {
        const menu = new Menu();
        this.plugin.cardActions.addCardItems(menu, card.file);
        menu.showAtMouseEvent(e);
      },
      render: () => this.render(),
    };
  }

  private routerAvailable(): boolean {
    return Platform.isDesktopApp && this.settings.routerEnabled && !this.isMobile;
  }

  private getRouter(): RouterPanel {
    if (!this.router) {
      this.router = new RouterPanel({
        app: this.app,
        cliPath: () => this.settings.routerCliPath,
        tasksFolder: () => this.settings.folder,
        openCard: (file) => { void this.openCard({ file, displayTitle: file.basename }); },
      });
    }
    return this.router;
  }

  private getArchiveContext(): ArchiveContext {
    return {
      settings: this.settings,
      app: this.app,
      openCard: (card) => { void this.openCard(card); },
    };
  }
}
