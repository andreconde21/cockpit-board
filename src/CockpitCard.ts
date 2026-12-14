import { agentAddress } from "./agent/open-agent";
import { TFile } from "obsidian";
import type { CardData, CardFrontmatter, ColumnConfig } from "./types";
import { resolveColumn } from "./rule-engine";
import { fmStr } from "./ui/dom-helpers.js";

export class CockpitCard implements CardData {
  file: TFile;
  rawStatus: string;
  title: string;
  project: string;
  due: string;
  time: string;
  dueEnd: string;
  completed: string;
  timeSpent: number;
  pomodoros: number;
  source: string;
  labels: string[];
  agent: string;
  order: number | null;
  checkedCount: number;
  totalChecks: number;
  hasDesc: boolean;
  column: string;
  id: string;

  constructor(file: TFile, fm: CardFrontmatter, content: string, columns: ColumnConfig[]) {
    this.file = file;
    this.rawStatus = fmStr(fm.status).trim().toLowerCase();
    this.title = fmStr(fm.title) || file.basename;
    this.project = fmStr(fm.project);
    this.due = fmStr(fm.due);
    this.time = fmStr(fm.time);
    this.dueEnd = fmStr(fm.due_end);
    this.completed = fmStr(fm.completed);
    this.timeSpent = fm.time_spent ? Number(fm.time_spent) : 0;
    this.pomodoros = fm.pomodoros ? Number(fm.pomodoros) : 0;
    this.source = fmStr(fm.source);
    this.labels = Array.isArray(fm.labels) ? fm.labels.filter(Boolean) : [];
    this.agent = agentAddress(fm.agent);
    const orderMatch = content.match(/^order:\s*(\d+)/m);
    this.order = orderMatch ? Number(orderMatch[1]) : (fm.order != null ? Number(fm.order) : null);
    this.checkedCount = (content.match(/^- \[x\]/gm) || []).length;
    this.totalChecks = (content.match(/^- \[.\]/gm) || []).length;
    const body = content.split("---").slice(2).join("---");
    this.hasDesc = body.split("\n").some(l =>
      l.trim() !== "" && !l.startsWith("#") && !l.startsWith("- [") && !l.startsWith("> ") && !l.startsWith("## ")
    );
    this.id = typeof fm.id === "number" ? String(fm.id) : fmStr(fm.id).trim();
    this.column = resolveColumn(this, columns);
  }

  get displayTitle(): string {
    return formatDisplayTitle(this.title, this.project);
  }
}

/** "[Project] Title", with a [[wikilink|alias]] project shown by its label. */
export function formatDisplayTitle(title: string, project: string): string {
  if (!project) return title;
  const wikilinkMatch = project.match(/^\[\[([^\]|]+)(?:\|([^\]]+))?\]\]$/);
  const projectLabel = (wikilinkMatch?.[2] || wikilinkMatch?.[1] || project).trim();
  return `[${projectLabel}] ${title}`;
}
