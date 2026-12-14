import { test } from "node:test";
import assert from "node:assert/strict";
import {
  cliError, countsSummary, expandHome, formatIn, formatWhen, isCardFileName, matcherSummary,
  parseSnapshot, setArgs,
} from "../src/router/router-data";

// Synthetic `inbound-router status --json` output (schema 1).
const SNAP = {
  schema: 1,
  generated_at: "2026-12-14T09:00:00+00:00",
  config_path: "/home/u/.config/inbound-router/config.toml",
  mode: "live",
  switches: { enabled: true, dry_run: false, actions_enabled: true, notify_on_append: false },
  notify_command: false,
  board_dir: "/vault/Tasks",
  preview_dir: "/state/preview",
  card_prefix: "triage-",
  sources: {
    email: { enabled: true, last_checkpoint: "2026-12-14T08:55:00+00:00", checkpoints: {}, last_24h: { card_created: 3, noise: 2, fetched: 9 }, last_24h_status: { ok: 3 } },
    signal: { enabled: false, last_checkpoint: null, checkpoints: {}, last_24h: {}, last_24h_status: {} },
  },
  routes: [
    { index: 0, name: "Acme mail", source: "email", matchers: { match_domain: ["acme.example", "acme.test", "acme.dev"] }, project: "acme", labels: [], actions: { notify_agent: "desk/1", enrich: "follow-up" }, enabled: true },
    { index: 1, name: "", source: "*", matchers: {}, project: "x", labels: [], actions: { notify_agent: "", enrich: "" }, enabled: false },
  ],
  timer: { active: "active", enabled: "enabled", service: "inactive", next_run: "2026-12-14T09:05:00+00:00", last_run: null },
  activity: [
    { ts: "2026-12-14T08:56:00+00:00", mode: "live", type: "card_created", source: "email", project: "acme", kind: "request", status: "ok", card: "triage-20261214-x.md" },
    { ts: "2026-12-14T08:50:00+00:00", type: "error", source: "whatsapp", unexpected: "ignored" },
  ],
};

test("parseSnapshot maps the CLI shape", () => {
  const s = parseSnapshot(JSON.stringify(SNAP));
  assert.equal(s.enabled, true);
  assert.equal(s.dryRun, false);
  assert.equal(s.actionsEnabled, true);
  assert.equal(s.notifyCommand, false);
  assert.deepEqual(s.sources.map((x) => [x.name, x.enabled]), [["email", true], ["signal", false]]);
  assert.equal(s.sources[0].last24h.card_created, 3);
  assert.equal(s.routes[0].notifyAgent, "desk/1");
  assert.equal(s.routes[1].name, "route 1");
  assert.equal(s.routes[1].enabled, false);
  assert.equal(s.timer.nextRun, "2026-12-14T09:05:00+00:00");
  assert.equal(s.timer.lastRun, null);
  assert.equal(s.activity.length, 2);
  assert.equal(s.activity[1].card, "");
  assert.equal("unexpected" in s.activity[1], false);
});

test("parseSnapshot: master switch defaults to on for older CLIs", () => {
  const old = { ...SNAP, switches: { dry_run: true, actions_enabled: false } };
  assert.equal(parseSnapshot(JSON.stringify(old)).enabled, true);
  const off = { ...SNAP, switches: { ...SNAP.switches, enabled: false } };
  assert.equal(parseSnapshot(JSON.stringify(off)).enabled, false);
});

test("parseSnapshot rejects non-JSON and other schemas", () => {
  assert.throws(() => parseSnapshot("Traceback..."), /did not print JSON/);
  assert.throws(() => parseSnapshot(JSON.stringify({ dry_run: true })), /schema 1/);
});

test("setArgs allows only the settable keys", () => {
  assert.deepEqual(setArgs("enabled", false), ["set", "enabled", "false"]);
  assert.deepEqual(setArgs("sources.email.enabled", true), ["set", "sources.email.enabled", "true"]);
  assert.deepEqual(setArgs("routes[3].notify_agent", ""), ["set", "routes[3].notify_agent", ""]);
  assert.throws(() => setArgs("board_dir", "/tmp"));
  assert.throws(() => setArgs("routes[1].project", "x"));
  assert.throws(() => setArgs("sources.email.enabled; rm", true));
});

test("isCardFileName accepts plain markdown names only", () => {
  assert.ok(isCardFileName("triage-20261214-x.md"));
  assert.ok(isCardFileName("inbox-1.md"));
  assert.ok(!isCardFileName("../x.md"));
  assert.ok(!isCardFileName("a/b.md"));
  assert.ok(!isCardFileName(".hidden.md"));
  assert.ok(!isCardFileName("x.txt"));
});

test("summaries", () => {
  assert.equal(matcherSummary("email", { match_domain: ["a", "b", "c"] }), "email · domain: a, b +1");
  assert.equal(matcherSummary("*", {}), "(no matcher: never matches)");
  assert.equal(countsSummary({ card_created: 3, noise: 2, fetched: 9 }), "3 created · 2 noise");
  assert.equal(countsSummary({ fetched: 1 }), "nothing");
});

test("time formatting", () => {
  const now = new Date(2026, 11, 14, 9, 0, 0);
  assert.equal(formatWhen(new Date(2026, 11, 14, 8, 5).toISOString(), now), "08:05");
  assert.equal(formatWhen(new Date(2026, 11, 13, 23, 59).toISOString(), now), "13 Dec 23:59");
  assert.equal(formatWhen(null, now), "never");
  assert.equal(formatWhen("garbage", now), "never");
  assert.equal(formatIn(new Date(2026, 11, 14, 9, 4).toISOString(), now), "in 4 min");
  assert.equal(formatIn(new Date(2026, 11, 14, 8, 59).toISOString(), now), "now");
  assert.equal(formatIn(null, now), "");
});

test("expandHome and cliError", () => {
  assert.equal(expandHome("~/bin/x", "/home/u"), "/home/u/bin/x");
  assert.equal(expandHome("/opt/x", "/home/u"), "/opt/x");
  assert.match(cliError(127, "", "/x"), /not found at \/x/);
  assert.equal(cliError(2, "warn\ninbound-router: set failed: expected true or false\n", "/x"), "set failed: expected true or false");
  assert.equal(cliError(3, "", "/x"), "inbound-router exited with code 3");
});
