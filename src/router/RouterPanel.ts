import { App, TFile, ToggleComponent, setIcon } from "obsidian";
import { loginEnv, nodeApis, runProcess, startDetached, type NodeApis, type RunResult } from "../node";
import { ConfirmModal } from "../ui/confirm-modal";
import {
  cliError, countsSummary, expandHome, formatIn, formatWhen, isCardFileName, matcherSummary,
  parseSnapshot, setArgs, type RouterSnapshot,
} from "./router-data";

const CLI_TIMEOUT_MS = 20000;
/** A remount (the board re-renders on every card change) refetches only past this age. */
const STALE_MS = 5000;

export interface RouterPanelHost {
  app: App;
  cliPath(): string;
  /** Tasks folder, searched first for a card file name. */
  tasksFolder(): string;
  openCard(file: TFile): void;
}

/**
 * The Router view: shows `inbound-router status --json` and flips settings
 * through `inbound-router set`. The CLI and its config.toml are the source of
 * truth; this panel never writes anything else. Desktop only.
 */
export class RouterPanel {
  private snap: RouterSnapshot | null = null;
  private fetchedAt = 0;
  private loadError = "";
  private busy = false;
  private pending: Promise<void> | null = null;
  /** Inline errors keyed by the setting they belong to ("" = status bar). */
  private errors = new Map<string, string>();
  private root: HTMLElement | null = null;
  private node: NodeApis | null = nodeApis();

  constructor(private host: RouterPanelHost) {}

  /** Render into `parent` from the last snapshot; refetch when stale. */
  mount(parent: HTMLElement): void {
    this.root = parent.createDiv({ cls: "cockpit-router-container" });
    this.draw();
    if (Date.now() - this.fetchedAt > STALE_MS) void this.refresh();
  }

  unmount(): void { this.root = null; }

  get mounted(): boolean { return !!this.root?.isConnected; }

  private resolvedCli(): string {
    return expandHome(this.host.cliPath(), this.node?.os.homedir() ?? "");
  }

  private async cli(args: string[]): Promise<RunResult> {
    if (!this.node) return { code: 127, stdout: "", stderr: "desktop only" };
    const env = await loginEnv(this.node);
    return runProcess(this.node, this.resolvedCli(), args, { env, timeoutMs: CLI_TIMEOUT_MS });
  }

  /** A snapshot fetched after now: waits out one already in flight (it may predate a write). */
  private async refreshAfterWrite(): Promise<void> {
    if (this.pending) await this.pending;
    await this.refresh();
  }

  /** Fetch a fresh snapshot (one at a time) and redraw. */
  refresh(): Promise<void> {
    if (this.pending) return this.pending;
    this.pending = (async () => {
      try {
        const r = await this.cli(["status", "--json"]);
        if (r.code !== 0) throw new Error(cliError(r.code, r.stderr, this.resolvedCli()));
        this.snap = parseSnapshot(r.stdout);
        this.loadError = "";
      } catch (e: unknown) {
        this.loadError = e instanceof Error ? e.message : String(e);
      } finally {
        this.fetchedAt = Date.now();
        this.pending = null;
        this.draw();
      }
    })();
    return this.pending;
  }

  private set(key: string, value: boolean | string): Promise<void> {
    return this.write(key, setArgs(key, value));
  }

  /** Run one writing CLI command; its error shows inline under `key`. */
  private async write(key: string, args: string[]): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.errors.delete(key);
    this.draw();
    try {
      const r = await this.cli(args);
      if (r.code !== 0) this.errors.set(key, cliError(r.code, r.stderr, this.resolvedCli()));
    } finally {
      this.busy = false;
      await this.refreshAfterWrite();
    }
  }

  private confirmThen(message: string, label: string, run: () => void): void {
    new ConfirmModal(this.host.app, message, run, label).open();
  }

  private async runNow(): Promise<void> {
    this.errors.delete("");
    this.busy = true;
    this.draw();
    try {
      const r = await this.cli(["run-now"]);
      if (r.code !== 0) this.errors.set("", cliError(r.code, r.stderr, this.resolvedCli()));
    } finally {
      this.busy = false;
    }
    // The service runs in the background; show it as "activating", then again later.
    await this.refreshAfterWrite();
    window.setTimeout(() => { if (this.mounted) void this.refresh(); }, 8000);
  }

  private async openConfig(): Promise<void> {
    const path = this.snap?.configPath;
    if (!this.node || !path) return;
    const platform = this.node.process.platform;
    const [cmd, args] = platform === "darwin" ? ["open", ["-t", path]]
      : platform === "win32" ? ["notepad", [path]]
      : ["xdg-open", [path]];
    try {
      await startDetached(this.node, cmd, args, { env: await loginEnv(this.node) });
    } catch (e: unknown) {
      this.errors.set("config", e instanceof Error ? e.message : String(e));
      this.draw();
    }
  }

  /** File name -> card file for the names in `names`; the tasks folder wins over elsewhere. */
  private findCards(names: Set<string>): Map<string, TFile> {
    const out = new Map<string, TFile>();
    if (!names.size) return out;
    const folder = this.host.tasksFolder().replace(/\/+$/, "");
    for (const f of this.host.app.vault.getMarkdownFiles()) {
      if (!names.has(f.name)) continue;
      const inTasks = !!folder && f.path.startsWith(`${folder}/`);
      if (!out.has(f.name) || inTasks) out.set(f.name, f);
    }
    return out;
  }

  // ── rendering ────────────────────────────────────────────

  private draw(): void {
    const root = this.root;
    if (!root) return;
    root.empty();
    if (!this.node) {
      root.createDiv({ cls: "cockpit-archive-empty", text: "The router view needs the desktop app." });
      return;
    }
    const s = this.snap;
    if (!s) {
      root.createDiv({
        cls: this.loadError ? "cockpit-router-error" : "cockpit-archive-loading",
        text: this.loadError || "Loading router status...",
      });
      return;
    }
    this.drawStatus(root, s);
    this.drawSources(root, s);
    this.drawRoutes(root, s);
    this.drawActivity(root, s);
    this.drawFooter(root, s);
  }

  private errorLine(parent: HTMLElement, key: string): void {
    const msg = this.errors.get(key);
    if (msg) parent.createDiv({ cls: "cockpit-router-error", text: msg });
  }

  private toggle(parent: HTMLElement, value: boolean, label: string, onChange: (v: boolean) => void): void {
    const t = new ToggleComponent(parent);
    t.setValue(value);
    t.setDisabled(this.busy);
    t.toggleEl.setAttr("aria-label", label);
    t.onChange((v) => {
      onChange(v);
      // Redraw from the snapshot: the toggle shows what the file says until
      // the CLI confirms (or snaps back when a confirmation is cancelled).
      this.draw();
    });
  }

  private drawStatus(root: HTMLElement, s: RouterSnapshot): void {
    const bar = root.createDiv({ cls: `cockpit-router-status ${s.enabled ? "" : "cockpit-router-status-off"}` });

    // Master switch: `inbound-router on|off` writes `enabled` and starts/stops the timer.
    const master = bar.createDiv({ cls: "cockpit-router-switch cockpit-router-master" });
    master.createSpan({ cls: "cockpit-router-master-label", text: "Router" });
    this.toggle(master, s.enabled, "Router on or off", (on) => {
      if (on) void this.write("enabled", ["on"]);
      else {
        this.confirmThen("Turn the router off? Runs stop (the timer is stopped too) until you turn it on again.",
          "Turn off", () => { void this.write("enabled", ["off"]); });
      }
    });
    master.createSpan({
      cls: `cockpit-router-badge ${s.enabled ? "cockpit-router-badge-live" : "cockpit-router-badge-off"}`,
      text: s.enabled ? "On" : "Off",
    });

    const mode = bar.createDiv({ cls: "cockpit-router-switch" });
    mode.createSpan({
      cls: `cockpit-router-badge ${s.dryRun ? "cockpit-router-badge-preview" : "cockpit-router-badge-live"}`,
      text: s.dryRun ? "Preview" : "Live",
    });
    this.toggle(mode, !s.dryRun, "Live mode", (live) => {
      if (live) {
        this.confirmThen("Go live? New cards will be written to the board instead of the preview folder. Run `inbound-router promote` first to keep the preview cards and checkpoints.",
          "Go live", () => { void this.set("dry_run", false); });
      } else {
        void this.set("dry_run", true);
      }
    });

    const act = bar.createDiv({ cls: "cockpit-router-switch" });
    act.createSpan({
      cls: `cockpit-router-badge ${s.actionsEnabled ? "cockpit-router-badge-live" : "cockpit-router-badge-off"}`,
      text: s.actionsEnabled ? "Actions on" : "Actions off",
    });
    this.toggle(act, s.actionsEnabled, "Actions", (on) => {
      if (on) {
        this.confirmThen("Turn actions on? Routes with a notify target will send `hc` messages to agents.",
          "Turn on", () => { void this.set("actions_enabled", true); });
      } else {
        void this.set("actions_enabled", false);
      }
    });

    const t = s.timer;
    const timer = bar.createDiv({ cls: "cockpit-router-timer" });
    const ok = t.active === "active";
    timer.createSpan({ cls: `cockpit-router-dot ${ok ? "cockpit-router-dot-ok" : "cockpit-router-dot-off"}` });
    let text = `Timer ${t.active}${t.enabled !== "enabled" ? ` (${t.enabled})` : ""}`;
    if (t.service === "activating" || t.service === "active") text += " · running now";
    else if (t.nextRun) text += ` · next ${formatWhen(t.nextRun)} (${formatIn(t.nextRun)})`;
    if (t.lastRun) text += ` · last ${formatWhen(t.lastRun)}`;
    timer.createSpan({ text });

    const right = bar.createDiv({ cls: "cockpit-router-actions" });
    const runBtn = right.createEl("button", { text: "Run now", cls: "mod-cta" });
    runBtn.disabled = this.busy || t.service === "activating";
    runBtn.addEventListener("click", () => { void this.runNow(); });
    const refreshBtn = right.createEl("button", { cls: "clickable-icon", attr: { "aria-label": "Refresh router status" } });
    setIcon(refreshBtn, "refresh-cw");
    refreshBtn.addEventListener("click", () => { void this.refresh(); });
    right.createSpan({ cls: "cockpit-router-muted", text: `Updated ${formatWhen(new Date(this.fetchedAt).toISOString())}` });

    if (this.loadError) root.createDiv({ cls: "cockpit-router-error", text: `Refresh failed: ${this.loadError}` });
    if (!s.enabled) {
      root.createDiv({ cls: "cockpit-router-note", text: "The router is off: runs exit at once and nothing is read. The settings below apply when it is on again." });
    }
    if (s.actionsEnabled && !s.notifyCommand && !s.dryRun) {
      root.createDiv({ cls: "cockpit-router-note", text: "Actions are on but no [notify] command is configured, so notify targets are only logged." });
    }
    this.errorLine(root, "");
    this.errorLine(root, "enabled");
    this.errorLine(root, "dry_run");
    this.errorLine(root, "actions_enabled");
  }

  private section(root: HTMLElement, title: string): HTMLElement {
    const sec = root.createDiv({ cls: "cockpit-router-section" });
    sec.createEl("h3", { text: title });
    return sec;
  }

  private drawSources(root: HTMLElement, s: RouterSnapshot): void {
    const sec = this.section(root, "Sources");
    const list = sec.createDiv({ cls: "cockpit-router-sources" });
    for (const src of s.sources) {
      const key = `sources.${src.name}.enabled`;
      const row = list.createDiv({ cls: `cockpit-router-source ${src.enabled ? "" : "cockpit-router-disabled"}` });
      row.createSpan({ cls: "cockpit-router-source-name", text: src.name });
      this.toggle(row, src.enabled, `${src.name} source`, (v) => { void this.set(key, v); });
      row.createSpan({ cls: "cockpit-router-muted", text: `checkpoint ${formatWhen(src.lastCheckpoint)}` });
      row.createSpan({ cls: "cockpit-router-counts", text: `24h: ${countsSummary(src.last24h)}` });
      this.errorLine(list, key);
    }
  }

  private drawRoutes(root: HTMLElement, s: RouterSnapshot): void {
    const sec = this.section(root, `Routes (${s.routes.length}, first match wins)`);
    if (!s.routes.length) {
      sec.createDiv({ cls: "cockpit-router-muted", text: "No routes in the config." });
      return;
    }
    const table = sec.createEl("table", { cls: "cockpit-router-table" });
    const head = table.createEl("thead").createEl("tr");
    for (const h of ["#", "Name", "Project", "Matchers", "Notify", "Enrich", "On"]) head.createEl("th", { text: h });
    const body = table.createEl("tbody");
    for (const r of s.routes) {
      const key = `routes[${r.index}].enabled`;
      const tr = body.createEl("tr", { cls: r.enabled ? "" : "cockpit-router-disabled" });
      tr.createEl("td", { cls: "cockpit-router-muted", text: String(r.index) });
      tr.createEl("td", { text: r.name });
      tr.createEl("td", { text: r.project });
      const m = matcherSummary(r.source, r.matchers);
      tr.createEl("td", { cls: "cockpit-router-matchers", text: m, attr: { title: m } });
      tr.createEl("td", { cls: r.notifyAgent ? "" : "cockpit-router-muted", text: r.notifyAgent || "-" });
      tr.createEl("td", { cls: r.enrich ? "" : "cockpit-router-muted", text: r.enrich || "-" });
      this.toggle(tr.createEl("td"), r.enabled, `Route ${r.name}`, (v) => { void this.set(key, v); });
      const msg = this.errors.get(key);
      if (msg) {
        const er = body.createEl("tr");
        er.createEl("td", { cls: "cockpit-router-error", text: msg, attr: { colspan: "7" } });
      }
    }
  }

  private drawActivity(root: HTMLElement, s: RouterSnapshot): void {
    const sec = this.section(root, "Recent activity");
    if (!s.activity.length) {
      sec.createDiv({ cls: "cockpit-router-muted", text: "No activity logged yet." });
      return;
    }
    const table = sec.createEl("table", { cls: "cockpit-router-table cockpit-router-activity" });
    const head = table.createEl("thead").createEl("tr");
    for (const h of ["Time", "Source", "Project", "Kind", "Status", "Card"]) head.createEl("th", { text: h });
    const body = table.createEl("tbody");
    const files = this.findCards(new Set(s.activity.filter((a) => a.mode === "live" && isCardFileName(a.card)).map((a) => a.card)));
    for (const a of s.activity) {
      const file = a.mode === "live" ? files.get(a.card) ?? null : null;
      const tr = body.createEl("tr", { cls: file ? "cockpit-router-clickable" : "" });
      tr.createEl("td", { text: formatWhen(a.ts) });
      tr.createEl("td", { text: a.source });
      tr.createEl("td", { text: a.project });
      tr.createEl("td", { text: a.kind });
      const status = a.type === "card_created" || a.type === "card_appended"
        ? `${a.type === "card_created" ? "created" : "appended"}${a.status && a.status !== "ok" ? ` (${a.status})` : ""}`
        : [a.type.replace(/_/g, " "), a.status, a.target].filter(Boolean).join(" ");
      tr.createEl("td", { cls: a.type === "error" ? "cockpit-router-error-text" : "", text: status });
      const cell = tr.createEl("td", { cls: "cockpit-router-card" });
      if (file) {
        cell.createEl("a", { text: a.card, cls: "internal-link" });
        tr.addEventListener("click", () => this.host.openCard(file));
      } else if (a.card) {
        cell.setText(a.card);
        cell.setAttr("title", a.mode === "live" ? "Card not found in the vault (moved or archived?)" : "Preview card: in the preview folder, outside the vault");
        cell.addClass("cockpit-router-muted");
      }
    }
  }

  private drawFooter(root: HTMLElement, s: RouterSnapshot): void {
    const foot = root.createDiv({ cls: "cockpit-router-footer" });
    const btn = foot.createEl("button", { text: "Open config file" });
    btn.addEventListener("click", () => { void this.openConfig(); });
    foot.createSpan({
      cls: "cockpit-router-muted",
      text: `${s.configPath} is the source of truth. These toggles edit it in place; anything else, edit the file. Changes apply on the next run.`,
    });
    this.errorLine(foot, "config");
  }
}
