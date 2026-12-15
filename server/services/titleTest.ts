/**
 * A/B tests on a live item, one at a time per item:
 * - Title test: run title A for N days, then title B for N days, keep the one with more views per day
 *   (watchers break near-ties).
 * - Price test: run price A, then price B. The lower price is only kept if it brought clearly more interest
 *   (more watchers and 30%+ more views per day); otherwise the higher price wins, because extra views alone
 *   don't pay for the discount.
 * A sale during a phase wins it outright. Each switch goes to every live listing like any other edit (and shows
 * in the item's history). Changing the title/price yourself stops the test. Tests can be started in batches.
 */
import type { Db, Item } from "../db.js";
import { getItem, logActivity } from "../db.js";
import { recordChanges } from "./history.js";
import { queueRevise } from "./jobs.js";
import { recordPriceChange } from "./priceAdvice.js";
import { kindsOf, KIND_LABEL, type Kind } from "./editLessons.js";

export type TestField = "title" | "price";

export function ensureTitleTests(db: Db) {
  db.exec(`CREATE TABLE IF NOT EXISTS title_tests (id INTEGER PRIMARY KEY, item_id INTEGER NOT NULL, a TEXT NOT NULL, b TEXT NOT NULL, days INTEGER NOT NULL,
    phase TEXT NOT NULL DEFAULT 'a', started_at TEXT NOT NULL, switched_at TEXT, ended_at TEXT, snap TEXT, a_stats TEXT, b_stats TEXT, winner TEXT, note TEXT)`);
  for (const col of ["field TEXT NOT NULL DEFAULT 'title'", "grp TEXT"])
    try {
      db.exec(`ALTER TABLE title_tests ADD COLUMN ${col}`);
    } catch {
      /* already there */
    }
}

interface Snap { views: number; watchers: number; sold: number }
interface PhaseStats { days: number; views: number; watchers: number; viewsPerDay: number; sold: boolean }
interface Row { id: number; item_id: number; field: TestField; grp: string | null; a: string; b: string; days: number; phase: "a" | "b" | "done"; started_at: string; switched_at: string | null; ended_at: string | null; snap: string | null; a_stats: string | null; b_stats: string | null; winner: string | null; note: string | null }

const DAY = 86400_000;
const money = (s: string | number) => `$${Number(s).toFixed(2)}`;
const show = (field: TestField, v: string) => (field === "price" ? money(v) : v);
const snapOf = (db: Db, item: Item): Snap => {
  const live = item.listings.filter((l) => l.status === "active" || l.status === "sold");
  return {
    views: live.reduce((a, l) => a + (l.views ?? 0), 0),
    watchers: live.reduce((a, l) => a + (l.watchers ?? 0), 0),
    sold: (db.prepare("SELECT COUNT(*) AS n FROM sales WHERE item_id = ?").get(item.id) as { n: number }).n,
  };
};
const phaseStats = (from: Snap, to: Snap, ms: number): PhaseStats => {
  const days = Math.max(ms / DAY, 0.01);
  const views = Math.max(0, to.views - from.views);
  return { days: Math.round(days * 10) / 10, views, watchers: Math.max(0, to.watchers - from.watchers), viewsPerDay: Math.round((views / days) * 10) / 10, sold: to.sold > from.sold };
};
const current = (item: Item, field: TestField) => (field === "price" ? String(item.price) : item.title);
const same = (field: TestField, x: string, y: string) => (field === "price" ? Math.abs(Number(x) - Number(y)) < 0.005 : x === y);

function setValue(db: Db, item: Item, field: TestField, value: string) {
  if (same(field, current(item, field), value)) return;
  if (field === "title") {
    db.prepare("UPDATE items SET title = ?, updated_at = datetime('now') WHERE id = ?").run(value, item.id);
    const batch = recordChanges(db, item.id, [{ field: "title", old: item.title, new: value }], "title test");
    queueRevise(db, item.id, ["title"], { batch, now: true });
  } else {
    const p = Number(value);
    db.prepare("UPDATE items SET price = ?, updated_at = datetime('now') WHERE id = ?").run(p, item.id);
    recordPriceChange(db, item.id, item.price, p, "price_test");
    const batch = recordChanges(db, item.id, [{ field: "price", old: item.price, new: p }], "price test");
    queueRevise(db, item.id, ["price"], { oldPrice: item.price, batch, now: true });
  }
}

const iso = (ms: number) => new Date(ms).toISOString();
const ms = (s: string) => Date.parse(s);
const bad = (msg: string, status = 400) => Object.assign(new Error(msg), { status });

/** Item ids that have a test running (automatic price drops leave them alone). */
export function itemsInTest(db: Db) {
  ensureTitleTests(db);
  return new Set((db.prepare("SELECT item_id FROM title_tests WHERE phase != 'done'").all() as { item_id: number }[]).map((r) => r.item_id));
}

function start(db: Db, itemId: number, field: TestField, b: string, days: number, now: number, grp: string | null) {
  ensureTitleTests(db);
  const item = getItem(db, itemId);
  if (!item) throw bad("Not found", 404);
  if (!item.listings.some((l) => l.status === "active")) throw bad("List the item first: a test needs a live listing to count views.");
  const running = db.prepare("SELECT field FROM title_tests WHERE item_id = ? AND phase != 'done'").get(itemId) as { field: TestField } | undefined;
  if (running) throw bad(`A ${running.field} test is already running for this item. One test at a time, so the results stay clear.`);
  if (field === "title" && b.trim().toLowerCase() === item.title.trim().toLowerCase()) throw bad("Title B is the same as the current title.");
  if (field === "price") {
    const p = Number(b);
    if (!(p > 0)) throw bad("Enter price B.");
    if (Math.abs(p - item.price) < 0.005) throw bad("Price B is the same as the current price.");
    if (item.min_price && p < item.min_price) throw bad(`Price B is below this item's minimum price (${money(item.min_price)}).`);
  }
  db.prepare("INSERT INTO title_tests (item_id, field, grp, a, b, days, phase, started_at, snap) VALUES (?, ?, ?, ?, ?, ?, 'a', ?, ?)").run(itemId, field, grp, current(item, field), field === "price" ? String(Number(b)) : b.trim(), days, iso(now), JSON.stringify(snapOf(db, item)));
  logActivity(db, "title-test", `${field === "price" ? "Price" : "Title"} test started: A for ${days} days, then B`, itemId);
}

export function startTitleTest(db: Db, itemId: number, b: string, days = 7, now = Date.now(), grp: string | null = null) {
  start(db, itemId, "title", b, days, now, grp);
  return titleTestFor(db, itemId, now);
}
export function startPriceTest(db: Db, itemId: number, b: number, days = 7, now = Date.now()) {
  start(db, itemId, "price", String(b), days, now, null);
  return titleTestFor(db, itemId, now, "price");
}

function finish(db: Db, t: Row, item: Item, winner: "a" | "b" | null, note: string, bStats: PhaseStats | null, now: number) {
  const keep = winner === "b" ? t.b : t.a;
  if (item.status !== "sold") setValue(db, item, t.field, keep);
  db.prepare("UPDATE title_tests SET phase = 'done', ended_at = ?, winner = ?, note = ?, b_stats = COALESCE(?, b_stats) WHERE id = ?").run(iso(now), winner, note, bStats ? JSON.stringify(bStats) : null, t.id);
  logActivity(db, "title-test", `${t.field === "price" ? "Price" : "Title"} test finished: ${note}`, t.item_id);
}

/** Who won when nothing sold. */
function decide(t: Row, a: PhaseStats, b: PhaseStats): { winner: "a" | "b" | null; note: string } {
  if (!a.views && !b.views && !a.watchers && !b.watchers) return { winner: null, note: `No views came in for either ${t.field}, so we couldn't tell. Kept ${show(t.field, t.a)}.` };
  if (t.field === "title") {
    const diff = a.viewsPerDay ? (b.viewsPerDay - a.viewsPerDay) / a.viewsPerDay : 1;
    if (Math.abs(diff) < 0.1) {
      const w = b.watchers > a.watchers ? "b" : "a";
      return { winner: w, note: `About the same views (${a.viewsPerDay} vs ${b.viewsPerDay}/day); kept ${w.toUpperCase()} for its watchers.` };
    }
    const w = diff > 0 ? "b" : "a";
    const [win, lose] = w === "b" ? [b, a] : [a, b];
    return { winner: w, note: `Title ${w.toUpperCase()} won: ${win.viewsPerDay} views/day vs ${lose.viewsPerDay}/day.` };
  }
  // Price: the lower price has to earn its discount.
  const lowKey: "a" | "b" = Number(t.b) < Number(t.a) ? "b" : "a";
  const highKey = lowKey === "a" ? "b" : "a";
  const low = lowKey === "a" ? a : b;
  const high = highKey === "a" ? a : b;
  const lowP = lowKey === "a" ? t.a : t.b;
  const highP = highKey === "a" ? t.a : t.b;
  const gap = money(Number(highP) - Number(lowP));
  if (low.watchers > high.watchers && low.viewsPerDay >= high.viewsPerDay * 1.3)
    return { winner: lowKey, note: `${money(lowP)} brought clearly more interest (${low.watchers} new watchers vs ${high.watchers}, ${low.viewsPerDay} vs ${high.viewsPerDay} views/day), so it's kept.` };
  return { winner: highKey, note: `${money(lowP)} didn't bring enough extra interest to be worth ${gap} less (${low.viewsPerDay} vs ${high.viewsPerDay} views/day, ${low.watchers} vs ${high.watchers} new watchers). Kept ${money(highP)}.` };
}

/** Move running tests along: switch A → B after N days, pick the winner after another N. */
export function titleTestsTick(db: Db, now = Date.now()) {
  ensureTitleTests(db);
  let moved = 0;
  for (const t of db.prepare("SELECT * FROM title_tests WHERE phase != 'done'").all() as unknown as Row[]) {
    const item = getItem(db, t.item_id);
    if (!item) {
      db.prepare("UPDATE title_tests SET phase = 'done', ended_at = ?, note = 'item deleted' WHERE id = ?").run(iso(now), t.id);
      continue;
    }
    const expected = t.phase === "a" ? t.a : t.b;
    const snap = JSON.parse(t.snap ?? "{}") as Snap;
    const cur = snapOf(db, item);
    const since = ms(t.phase === "a" ? t.started_at : t.switched_at!);
    const stats = phaseStats(snap, cur, now - since);
    if (stats.sold) {
      // A sale settles it.
      if (t.phase === "a") db.prepare("UPDATE title_tests SET a_stats = ? WHERE id = ?").run(JSON.stringify(stats), t.id);
      finish(db, t, item, t.phase as "a" | "b", `It sold with ${t.field} ${t.phase.toUpperCase()}${t.field === "price" ? ` (${money(expected)})` : ""}.`, t.phase === "b" ? stats : null, now);
      moved++;
      continue;
    }
    if (!same(t.field, current(item, t.field), expected)) {
      db.prepare("UPDATE title_tests SET phase = 'done', ended_at = ?, note = ? WHERE id = ?").run(iso(now), `You changed the ${t.field} yourself, so the test stopped.`, t.id);
      moved++;
      continue;
    }
    if (now - since < t.days * DAY) continue;
    if (t.phase === "a") {
      db.prepare("UPDATE title_tests SET phase = 'b', switched_at = ?, a_stats = ?, snap = ? WHERE id = ?").run(iso(now), JSON.stringify(stats), JSON.stringify(cur), t.id);
      setValue(db, item, t.field, t.b);
      logActivity(db, "title-test", `${t.field === "price" ? "Price" : "Title"} test: switched to B for ${t.days} days`, t.item_id);
    } else {
      const d = decide(t, JSON.parse(t.a_stats ?? "{}") as PhaseStats, stats);
      finish(db, t, item, d.winner, d.note, stats, now);
    }
    moved++;
  }
  return moved;
}

export function stopTitleTest(db: Db, itemId: number, keep: "a" | "b" = "a", now = Date.now()) {
  ensureTitleTests(db);
  const t = db.prepare("SELECT * FROM title_tests WHERE item_id = ? AND phase != 'done'").get(itemId) as unknown as Row | undefined;
  if (!t) throw bad("No test running.", 404);
  const item = getItem(db, itemId)!;
  finish(db, t, item, null, `Stopped early; kept ${t.field} ${keep.toUpperCase()}.`, null, now);
  if (keep === "b") {
    setValue(db, getItem(db, itemId)!, t.field, t.b);
    db.prepare("UPDATE title_tests SET winner = 'b' WHERE id = ?").run(t.id);
  }
  return titleTestFor(db, itemId, now, t.field);
}

function view(db: Db, t: Row, now: number) {
  const item = getItem(db, t.item_id);
  const a = t.a_stats ? (JSON.parse(t.a_stats) as PhaseStats) : null;
  let b = t.b_stats ? (JSON.parse(t.b_stats) as PhaseStats) : null;
  let soFar: PhaseStats | null = null;
  if (t.phase !== "done" && item) {
    soFar = phaseStats(JSON.parse(t.snap ?? "{}") as Snap, snapOf(db, item), now - ms(t.phase === "a" ? t.started_at : t.switched_at!));
    if (t.phase === "b") b = soFar;
  }
  const phaseStart = t.phase === "b" ? t.switched_at! : t.started_at;
  return {
    id: t.id,
    itemId: t.item_id,
    field: t.field,
    grp: t.grp,
    a: t.a,
    b: t.b,
    days: t.days,
    phase: t.phase,
    startedAt: t.started_at,
    nextAt: t.phase === "done" ? null : iso(ms(phaseStart) + t.days * DAY),
    aStats: t.phase === "a" ? soFar : a,
    bStats: b,
    winner: t.winner,
    note: t.note,
    endedAt: t.ended_at,
  };
}

/** The item's latest test of that kind (or any kind), with numbers so far. */
export function titleTestFor(db: Db, itemId: number, now = Date.now(), field: TestField = "title") {
  ensureTitleTests(db);
  const t = db.prepare("SELECT * FROM title_tests WHERE item_id = ? AND field = ? ORDER BY id DESC LIMIT 1").get(itemId, field) as unknown as Row | undefined;
  return t ? view(db, t, now) : null;
}

/* ---------------- Batches ---------------- */

/** Start title tests on many items at once; `suggest` writes each title B (the AI fresh-title writer). */
export async function startTitleTestBatch(db: Db, itemIds: number[], suggest: (itemId: number) => Promise<string>, days = 7, now = Date.now()) {
  ensureTitleTests(db);
  const grp = `t${now.toString(36)}${Math.random().toString(36).slice(2, 5)}`;
  const busy = itemsInTest(db);
  const started: { itemId: number; a: string; b: string }[] = [];
  const skipped: { itemId: number; reason: string }[] = [];
  for (const id of itemIds) {
    if (busy.has(id)) {
      skipped.push({ itemId: id, reason: "a test is already running" });
      continue;
    }
    try {
      const b = await suggest(id);
      const t = startTitleTest(db, id, b, days, now, grp);
      started.push({ itemId: id, a: t!.a, b: t!.b });
    } catch (e) {
      skipped.push({ itemId: id, reason: e instanceof Error ? e.message : String(e) });
      if (/budget|limit|no ai|not set up|api key/i.test(String(e))) break; // no point trying the rest
    }
  }
  return { grp: started.length ? grp : null, days, started, skipped };
}

/** Every test, newest first, plus a summary per batch and overall. */
export function testsOverview(db: Db, now = Date.now()) {
  ensureTitleTests(db);
  const rows = db.prepare("SELECT t.*, i.title AS item_title FROM title_tests t LEFT JOIN items i ON i.id = t.item_id ORDER BY t.id DESC LIMIT 200").all() as unknown as (Row & { item_title: string | null })[];
  const tests = rows.map((r) => ({ ...view(db, r, now), itemTitle: r.item_title ?? "(deleted)" }));
  const summarize = (ts: typeof tests) => {
    const done = ts.filter((t) => t.phase === "done");
    const lifts = done
      .filter((t) => t.field === "title" && t.aStats?.viewsPerDay && t.bStats)
      .map((t) => ((t.bStats!.viewsPerDay - t.aStats!.viewsPerDay) / t.aStats!.viewsPerDay) * 100);
    return {
      total: ts.length,
      running: ts.length - done.length,
      done: done.length,
      bWon: done.filter((t) => t.winner === "b").length,
      aWon: done.filter((t) => t.winner === "a").length,
      sold: done.filter((t) => /^It sold/.test(t.note ?? "")).length,
      avgLiftB: lifts.length ? Math.round(lifts.reduce((x, y) => x + y, 0) / lifts.length) : null,
    };
  };
  const groups = [...new Set(tests.filter((t) => t.grp).map((t) => t.grp!))].map((g) => {
    const ts = tests.filter((t) => t.grp === g);
    return { grp: g, startedAt: ts[ts.length - 1].startedAt, days: ts[0].days, ...summarize(ts) };
  });
  return { summary: summarize(tests), groups, tests };
}

/* ---------------- Lessons from finished title tests (fed to the AI title writer) ---------------- */

/** Finished title tests with a clear winner: winner vs loser, what changed between them, and how often each change won. */
export function titleTestLessons(db: Db, limit = 6) {
  ensureTitleTests(db);
  const rows = db.prepare("SELECT * FROM title_tests WHERE field = 'title' AND phase = 'done' AND winner IN ('a','b') AND a_stats IS NOT NULL ORDER BY id DESC LIMIT 100").all() as unknown as Row[];
  const pairs: { winner: string; loser: string; why: string }[] = [];
  const kinds = new Map<Kind, { won: number; lost: number }>();
  for (const r of rows) {
    if (/^Stopped early/.test(r.note ?? "")) continue;
    const winner = r.winner === "b" ? r.b : r.a;
    const loser = r.winner === "b" ? r.a : r.b;
    pairs.push({ winner, loser, why: r.note ?? "" });
    const item = getItem(db, r.item_id) ?? ({ brand: "", size: "" } as unknown as Item);
    // What B did differently from A; did that side win?
    for (const k of kindsOf([{ field: "title", old: r.a, new: r.b }], item)) {
      if (k === "reworded") continue;
      const c = kinds.get(k) ?? { won: 0, lost: 0 };
      if (r.winner === "b") c.won++;
      else c.lost++;
      kinds.set(k, c);
    }
  }
  const patterns = [...kinds.entries()]
    .filter(([, c]) => c.won + c.lost >= 2)
    .map(([k, c]) => ({ kind: k, label: KIND_LABEL[k], won: c.won, tests: c.won + c.lost }))
    .sort((x, y) => y.won / y.tests - x.won / x.tests);
  return { tests: pairs.length, pairs: pairs.slice(0, limit), patterns };
}

/** The same, as a few lines for an AI prompt ("" when there's nothing yet). */
export function titleLessonsPrompt(db: Db) {
  const l = titleTestLessons(db, 5);
  if (!l.pairs.length) return "";
  return [
    "In this seller's own A/B tests (same item, two titles, a week each, measured by views per day), these titles won:",
    ...l.pairs.map((p) => `- WON: ${p.winner}\n  LOST: ${p.loser}`),
    ...l.patterns.map((p) => `- "${p.label.toLowerCase()}" won ${p.won} of ${p.tests} tests`),
    "Write in the style of the winners.",
  ].join("\n");
}
