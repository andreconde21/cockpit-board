// Data side of the Router view: the shape of `inbound-router status --json`,
// a defensive parser, and the small formatting helpers the view uses. No
// Obsidian or Node imports, so it runs under `node --test`.

export interface RouterSource {
  name: string;
  enabled: boolean;
  lastCheckpoint: string | null;
  last24h: Record<string, number>;
}

export interface RouterRoute {
  index: number;
  name: string;
  source: string;
  matchers: Record<string, string[]>;
  project: string;
  notifyAgent: string;
  enrich: string;
  enabled: boolean;
}

export interface RouterActivity {
  ts: string;
  mode: string;
  type: string;
  source: string;
  project: string;
  kind: string;
  status: string;
  card: string;
  target: string;
}

export interface RouterTimer {
  active: string;
  enabled: string;
  service: string;
  nextRun: string | null;
  lastRun: string | null;
}

export interface RouterSnapshot {
  configPath: string;
  mode: string;
  /** Master switch (`enabled` in config.toml). */
  enabled: boolean;
  dryRun: boolean;
  actionsEnabled: boolean;
  /** A `[notify] command` is configured. */
  notifyCommand: boolean;
  sources: RouterSource[];
  routes: RouterRoute[];
  timer: RouterTimer;
  activity: RouterActivity[];
}

type Json = Record<string, unknown>;

const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");
const strOrNull = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

function counts(v: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (isObj(v)) for (const [k, n] of Object.entries(v)) if (typeof n === "number") out[k] = n;
  return out;
}

/** Parse `status --json` output. Throws an Error with a readable message. */
export function parseSnapshot(stdout: string): RouterSnapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    throw new Error("inbound-router status --json did not print JSON");
  }
  if (!isObj(raw) || raw.schema !== 1 || !isObj(raw.switches)) {
    throw new Error("unexpected status --json output (schema 1 expected; is inbound-router up to date?)");
  }
  const sw = raw.switches;
  const sources: RouterSource[] = [];
  if (isObj(raw.sources)) {
    for (const [name, s] of Object.entries(raw.sources)) {
      if (!isObj(s)) continue;
      sources.push({ name, enabled: s.enabled === true, lastCheckpoint: strOrNull(s.last_checkpoint), last24h: counts(s.last_24h) });
    }
  }
  const routes: RouterRoute[] = [];
  if (Array.isArray(raw.routes)) {
    for (const r of raw.routes) {
      if (!isObj(r) || typeof r.index !== "number") continue;
      const matchers: Record<string, string[]> = {};
      if (isObj(r.matchers)) {
        for (const [k, v] of Object.entries(r.matchers)) {
          if (Array.isArray(v)) matchers[k] = v.map(str).filter(Boolean);
        }
      }
      const actions = isObj(r.actions) ? r.actions : {};
      routes.push({
        index: r.index,
        name: str(r.name) || `route ${r.index}`,
        source: str(r.source) || "*",
        matchers,
        project: str(r.project),
        notifyAgent: str(actions.notify_agent),
        enrich: str(actions.enrich),
        enabled: r.enabled !== false,
      });
    }
  }
  const t = isObj(raw.timer) ? raw.timer : {};
  const activity: RouterActivity[] = [];
  if (Array.isArray(raw.activity)) {
    for (const a of raw.activity) {
      if (!isObj(a)) continue;
      activity.push({
        ts: str(a.ts), mode: str(a.mode), type: str(a.type), source: str(a.source), project: str(a.project),
        kind: str(a.kind), status: str(a.status), card: str(a.card), target: str(a.target),
      });
    }
  }
  return {
    configPath: str(raw.config_path),
    mode: str(raw.mode),
    enabled: sw.enabled !== false,
    notifyCommand: raw.notify_command !== false,
    dryRun: sw.dry_run === true,
    actionsEnabled: sw.actions_enabled === true,
    sources,
    routes,
    timer: {
      active: str(t.active) || "unknown",
      enabled: str(t.enabled) || "unknown",
      service: str(t.service) || "unknown",
      nextRun: strOrNull(t.next_run),
      lastRun: strOrNull(t.last_run),
    },
    activity,
  };
}

/** `~/x` -> `<home>/x`. */
export function expandHome(p: string, home: string): string {
  const s = p.trim();
  if (s === "~") return home;
  if (s.startsWith("~/")) return `${home}/${s.slice(2)}`;
  return s;
}

/** A card file name the board can open: a markdown file name, no folders. */
export function isCardFileName(name: string): boolean {
  return /^[^/\\]+\.md$/.test(name) && !name.startsWith(".");
}

const MATCHER_LABELS: Record<string, string> = {
  match_chat: "chat",
  match_sender: "sender",
  match_domain: "domain",
  match_subject: "subject",
  match_project_hint: "hint",
};

/** "domain: a.pt, b.pt · chat: LF site*" with at most `max` patterns per matcher. */
export function matcherSummary(source: string, matchers: Record<string, string[]>, max = 2): string {
  const parts: string[] = [];
  if (source && source !== "*") parts.push(source);
  for (const [k, pats] of Object.entries(matchers)) {
    if (!pats.length) continue;
    const shown = pats.slice(0, max).join(", ");
    const more = pats.length > max ? ` +${pats.length - max}` : "";
    parts.push(`${MATCHER_LABELS[k] ?? k}: ${shown}${more}`);
  }
  return parts.join(" · ") || "(no matcher: never matches)";
}

const COUNT_LABELS: [string, string][] = [
  ["card_created", "created"],
  ["card_appended", "appended"],
  ["noise", "noise"],
  ["skip_own", "own"],
  ["notify", "notified"],
  ["would_notify", "would notify"],
  ["error", "errors"],
];

/** "3 created · 1 noise", or "nothing" when no card-level events. */
export function countsSummary(c: Record<string, number>): string {
  const parts = COUNT_LABELS.filter(([k]) => c[k]).map(([k, label]) => `${c[k]} ${label}`);
  return parts.length ? parts.join(" · ") : "nothing";
}

function pad(n: number): string { return n < 10 ? `0${n}` : String(n); }

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "08:41" today, "13 Dec 08:41" otherwise, "never" for null/invalid. */
export function formatWhen(iso: string | null, now: Date = new Date()): string {
  if (!iso) return "never";
  const d = new Date(iso);
  if (isNaN(d.getTime())) return "never";
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  return sameDay ? hm : `${d.getDate()} ${MONTHS[d.getMonth()]} ${hm}`;
}

/** "in 3 min", "in 40 s", "now", "" when unknown. */
export function formatIn(iso: string | null, now: Date = new Date()): string {
  if (!iso) return "";
  const t = new Date(iso).getTime();
  if (isNaN(t)) return "";
  const s = Math.round((t - now.getTime()) / 1000);
  if (s <= 0) return "now";
  if (s < 60) return `in ${s} s`;
  if (s < 3600) return `in ${Math.round(s / 60)} min`;
  return `in ${Math.round(s / 3600)} h`;
}

/** Argument list for one toggle; the CLI validates again. */
export function setArgs(key: string, value: boolean | string): string[] {
  const ok = /^(enabled|dry_run|actions_enabled|sources\.[a-z]+\.enabled|routes\[\d+\]\.(enabled|notify_agent))$/.test(key);
  if (!ok) throw new Error(`not a settable key: ${key}`);
  return ["set", key, typeof value === "boolean" ? String(value) : value];
}

/** The CLI's own error line, without its "inbound-router: " prefix, one line. */
export function cliError(code: number, stderr: string, cliPath: string): string {
  if (code === 127) return `inbound-router not found at ${cliPath}. Set the path in Settings > Cockpit board > Inbound router.`;
  if (code === 124) return "inbound-router did not answer within 20 s.";
  const line = stderr.split("\n").map((l) => l.trim()).filter(Boolean).pop() ?? "";
  return (line.replace(/^inbound-router:\s*/, "") || `inbound-router exited with code ${code}`).slice(0, 300);
}
