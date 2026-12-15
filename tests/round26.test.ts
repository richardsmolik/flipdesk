import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import express from "express";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Workspaces } from "../server/workspaces.js";
import { getItem, setSetting, type Db } from "../server/db.js";
import { processApiJobs } from "../server/services/jobs.js";
import { resetHealth } from "../server/health.js";
import { setAiCostSink, setAiKeys, setAiRouting } from "../server/services/llm.js";
import { titleLessonsPrompt, titleTestsTick } from "../server/services/titleTest.js";
import { applyAutoPriceDrops } from "../server/services/ebayTools.js";
import { fixFor } from "../server/services/updateFixes.js";
import { buildDigest } from "../server/services/digest.js";

const KEYS = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "OPENAI_API_KEY", "MOONSHOT_API_KEY", "OPENAI_MODEL", "KIMI_MODEL", "EBAY_CLIENT_ID", "EBAY_CLIENT_SECRET", "EBAY_ENV", "PUBLIC_BASE_URL"];
let dir: string;
beforeEach(() => {
  for (const k of KEYS) delete process.env[k];
  setAiRouting({ order: [], models: {} });
  setAiKeys({});
  setAiCostSink(null);
  resetHealth();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "fd-r26-"));
});
afterEach(() => {
  for (const k of KEYS) delete process.env[k];
  vi.unstubAllGlobals();
  vi.useRealTimers();
  setAiRouting({ order: [], models: {} });
  fs.rmSync(dir, { recursive: true, force: true });
});
function shop() {
  const shops = new Workspaces({ dataDir: dir, mainDb: path.join(dir, "flipdesk.db"), mainUploads: path.join(dir, "uploads"), password: "" });
  return { shops, db: shops.get("main")!.db, app: express().use(shops.handler()) };
}
const chat = (content: string) => new Response(JSON.stringify({ model: "served", choices: [{ message: { content }, finish_reason: "stop" }], usage: { prompt_tokens: 1000, completion_tokens: 200 } }), { headers: { "content-type": "application/json" } });

/** Fake eBay (+ a fake OpenAI that adds the brand to whatever title it's shown). `fail.msg` makes updates fail. */
function fakes(db: Db, opts: { ai?: boolean } = {}) {
  process.env.EBAY_CLIENT_ID = "id";
  process.env.EBAY_CLIENT_SECRET = "s";
  process.env.EBAY_ENV = "production";
  process.env.PUBLIC_BASE_URL = "https://flip.example.com";
  if (opts.ai) {
    process.env.OPENAI_API_KEY = "o";
    process.env.OPENAI_MODEL = "gpt-9";
  }
  db.prepare("INSERT INTO connections (marketplace, status, credentials) VALUES ('ebay', 'connected', ?)").run(JSON.stringify({ refresh_token: "r", access_token: "a", expires_at: Date.now() + 3600_000 }));
  const puts: string[] = [];
  const aiBodies: string[] = [];
  const fail = { msg: "" };
  vi.stubGlobal("fetch", async (u: string, init?: RequestInit) => {
    const url = new URL(u);
    if (url.host === "api.openai.com") {
      const body = String(init?.body ?? "");
      aiBodies.push(body);
      const cur = body.match(/Current title: ([^\\"]+)/)?.[1] ?? "item";
      return chat(JSON.stringify({ title: `Pyrex ${cur} Vintage`, why: "Adds the brand buyers search for." }));
    }
    if (url.pathname.endsWith("/oauth2/token")) return new Response(JSON.stringify({ access_token: "a", expires_in: 7200 }));
    if (init?.method === "PUT") {
      if (fail.msg) return new Response(JSON.stringify({ errors: [{ message: fail.msg }] }), { status: 400 });
      puts.push(JSON.parse(String(init.body)).product.title);
    }
    if ((init?.method ?? "GET") === "GET" && url.pathname.endsWith("/offer")) return new Response(JSON.stringify({ offers: [{ offerId: "OF1" }] }));
    return new Response(null, { status: 204 });
  });
  return { puts, fail, aiBodies };
}
function item(db: Db, title: string, price = 50, opts: { brand?: string; days?: number; min?: number } = {}) {
  const id = Number(db.prepare("INSERT INTO items (sku, title, price, status, brand, min_price, created_at) VALUES (?, ?, ?, 'active', ?, ?, datetime('now', ?))").run(`I${Math.random()}`, title, price, opts.brand ?? "", opts.min ?? null, `-${opts.days ?? 10} days`).lastInsertRowid);
  db.prepare("INSERT INTO photos (item_id, path, position) VALUES (?, 'https://img.example.com/a.jpg', 0)").run(id);
  db.prepare("INSERT INTO listings (item_id, marketplace, status, price, external_id, listed_at, views, watchers) VALUES (?, 'ebay', 'active', ?, ?, datetime('now', ?), 100, 2)").run(id, price, `E${id}`, `-${opts.days ?? 10} days`);
  return id;
}
const DAY = 86400_000;
const ago = (d: number) => new Date(Date.now() - d * DAY).toISOString();
/** Finish phase A and B of every running test with the given eBay view totals. */
function runPhases(db: Db, itemId: number, viewsAfterA: number, viewsAfterB: number, watchersAfterB?: number) {
  db.prepare("UPDATE title_tests SET started_at = ? WHERE item_id = ? AND phase = 'a'").run(ago(8), itemId);
  db.prepare("UPDATE listings SET views = ? WHERE item_id = ?").run(viewsAfterA, itemId);
  titleTestsTick(db);
  db.prepare("UPDATE title_tests SET switched_at = ? WHERE item_id = ? AND phase = 'b'").run(ago(8), itemId);
  db.prepare("UPDATE listings SET views = ?, watchers = COALESCE(?, watchers) WHERE item_id = ?").run(viewsAfterB, watchersAfterB ?? null, itemId);
  titleTestsTick(db);
}

describe("title tests on many items at once, and the AI learns from the winners", () => {
  it("starts AI-written title B on the stalest items, reports per batch, and feeds winners into the next title the AI writes", async () => {
    const { app, db } = shop();
    const { aiBodies, puts } = fakes(db, { ai: true });
    const a = item(db, "Glass bowl", 30, { brand: "Pyrex", days: 60 });
    const b = item(db, "Casserole dish", 30, { brand: "Pyrex", days: 50 });
    const c = item(db, "Mixing bowl", 30, { brand: "Pyrex", days: 40 });
    item(db, "New thing", 30, { days: 3 }); // too new to test
    const r = (await request(app).post("/api/tests/title-batch").send({ count: 2, days: 7 }).expect(200)).body;
    expect(r.started.map((s: { itemId: number }) => s.itemId)).toEqual([a, b]); // stalest first
    expect(r.started[0]).toMatchObject({ a: "Glass bowl", b: "Pyrex Glass bowl Vintage" });
    let o = (await request(app).get("/api/tests").expect(200)).body;
    expect(o.summary).toMatchObject({ total: 2, running: 2 });
    expect(o.groups[0]).toMatchObject({ grp: r.grp, total: 2, running: 2 });
    // a second batch skips items already under test
    const r2 = (await request(app).post("/api/tests/title-batch").send({ count: 5 }).expect(200)).body;
    expect(r2.started.map((s: { itemId: number }) => s.itemId)).toEqual([c]);

    // all three: B (brand added) gets more views per day
    for (const id of [a, b, c]) runPhases(db, id, 180, 420);
    await processApiJobs(db);
    expect(puts).toContain("Pyrex Glass bowl Vintage");
    o = (await request(app).get("/api/tests")).body;
    expect(o.groups.find((g: { grp: string }) => g.grp === r.grp)).toMatchObject({ done: 2, bWon: 2, aWon: 0, avgLiftB: 200 });
    expect(o.lessons.tests).toBe(3);
    expect(o.lessons.patterns.find((p: { kind: string }) => p.kind === "brand")).toMatchObject({ won: 3, tests: 3 });

    const prompt = titleLessonsPrompt(db);
    expect(prompt).toMatch(/WON: Pyrex Glass bowl Vintage\n {2}LOST: Glass bowl/);
    expect(prompt).toMatch(/"added the brand to the title" won 3 of 3 tests/);
    // the next fresh title the AI writes is shown what won
    const d = item(db, "Pie dish", 20, { brand: "Pyrex", days: 45 });
    await request(app).post(`/api/items/${d}/fresh-title`).expect(200);
    expect(aiBodies.at(-1)).toMatch(/these titles won/);
  });
});

describe("price test", () => {
  it("keeps the higher price unless the lower one brought clearly more interest; a sale settles it", async () => {
    const { app, db } = shop();
    fakes(db);
    const id = item(db, "Brass lamp", 50, { min: 30 });
    await request(app).post(`/api/items/${id}/price-test`).send({ b: 25 }).expect(400); // below the minimum
    const t0 = (await request(app).post(`/api/items/${id}/price-test`).send({ b: 42, days: 7 }).expect(200)).body;
    expect(t0).toMatchObject({ field: "price", phase: "a", a: "50", b: "42" });
    await request(app).post(`/api/items/${id}/title-test`).send({ b: "Other title" }).expect(400); // one test at a time
    // automatic price drops leave it alone while testing
    setSetting(db, "autoDrop", { enabled: true, afterDays: 0, everyDays: 1, dropPct: 10 });
    applyAutoPriceDrops(db);
    expect(getItem(db, id)!.price).toBe(50);
    // A: 80 views; B ($42): 100 views, no new watchers -> not worth $8 less
    runPhases(db, id, 180, 280);
    let t = (await request(app).get(`/api/items/${id}/price-test`)).body;
    expect(t).toMatchObject({ phase: "done", winner: "a" });
    expect(t.note).toMatch(/\$42\.00 didn't bring enough extra interest to be worth \$8\.00 less/);
    expect(getItem(db, id)!.price).toBe(50);
    expect(db.prepare("SELECT price FROM listings WHERE item_id = ?").get(id)).toEqual({ price: 50 });
    const h = (await request(app).get(`/api/items/${id}/history`)).body as { title: string; kind: string }[];
    expect(h.filter((e) => e.title === "Price test")).toHaveLength(2);
    expect(h.some((e) => e.kind === "drop")).toBe(false);

    // second item: the lower price brings watchers and twice the views -> kept
    const id2 = item(db, "Rug", 50);
    await request(app).post(`/api/items/${id2}/price-test`).send({ b: 44 }).expect(200);
    runPhases(db, id2, 180, 420, 7);
    t = (await request(app).get(`/api/items/${id2}/price-test`)).body;
    expect(t).toMatchObject({ winner: "b" });
    expect(getItem(db, id2)!.price).toBe(44);

    // third: sells during B -> B
    const id3 = item(db, "Vase", 50);
    await request(app).post(`/api/items/${id3}/price-test`).send({ b: 45 }).expect(200);
    db.prepare("UPDATE title_tests SET started_at = ? WHERE item_id = ?").run(ago(8), id3);
    titleTestsTick(db);
    db.prepare("INSERT INTO sales (item_id, marketplace, quantity, sale_price) VALUES (?, 'ebay', 1, 45)").run(id3);
    t = (await request(app).get(`/api/items/${id3}/price-test`)).body;
    expect(t).toMatchObject({ winner: "b", note: "It sold with price B ($45.00)." });
  });
});

describe("fix-it suggestions for refused updates", () => {
  it("offers to remove the banned word, and one tap fixes the item and sends it again", async () => {
    const { app, db } = shop();
    const { puts, fail } = fakes(db);
    const id = item(db, "Old title");
    fail.msg = 'Your title contains a prohibited word: "Replica". Please remove it.';
    await request(app).patch(`/api/items/${id}`).send({ title: "Vintage Replica Brass Lamp" }).expect(200);
    for (let i = 0; i < 3; i++) await processApiJobs(db);
    const f = (await request(app).get("/api/failed-updates")).body;
    expect(f[0].fix).toMatchObject({ kind: "remove-word", label: "Remove “Replica” from the title", apply: { field: "title", value: "Vintage Brass Lamp" } });
    fail.msg = "";
    const r = (await request(app).post(`/api/failed-updates/${f[0].jobId}/fix`).expect(200)).body;
    expect(r).toMatchObject({ fixed: "Remove “Replica” from the title", stillFailing: [] });
    expect(r.item.title).toBe("Vintage Brass Lamp");
    expect(puts.at(-1)).toBe("Vintage Brass Lamp");
    await request(app).post(`/api/failed-updates/${f[0].jobId}/fix`).expect(404);
  });

  it("reads the common refusals", () => {
    const it0 = { id: 1, title: "Nike Air Max 90 Mens Size 10 White Running Shoes Great Condition Original Box Rare Colorway 2019", brand: "Nike", size: "10", color: "White", description: "See www.myshop.com", specifics: {}, price: 0.5 } as unknown as Parameters<typeof fixFor>[1];
    expect(fixFor("The item specific Brand is missing.", { ...it0, title: "Shoes" }, "eBay")).toMatchObject({ kind: "fill-detail", apply: { field: "specifics", value: { Brand: "Nike" } } });
    expect(fixFor("The item specific Department is missing.", { ...it0, title: "Shoes" }, "eBay")).toMatchObject({ kind: "fill-detail", href: "/items/1" });
    expect(fixFor("Title exceeds the maximum length", it0, "eBay")?.apply?.value).toBe("Nike Air Max 90 Mens Size 10 White Running Shoes Great Condition Original Box");
    expect(fixFor("invalid_grant: token has expired", it0, "eBay")).toMatchObject({ kind: "reconnect", href: "/connections" });
    expect(fixFor("429 Too Many Requests", it0, "Etsy")).toMatchObject({ kind: "wait" });
    expect(fixFor("Links to other websites are not allowed in the description", { ...it0, title: "Shoes" }, "eBay")).toMatchObject({ kind: "remove-links", apply: { value: "See" } });
    expect(fixFor("Price must be at least $0.99", { ...it0, title: "Shoes" }, "eBay")).toMatchObject({ kind: "raise-price", apply: { value: 0.99 } });
    expect(fixFor("Something odd happened", { ...it0, title: "Shoes" }, "eBay")).toBeNull();
  });
});

describe("what worked, in the Monday summary", () => {
  it("adds the top lesson and how many live items could still use it", async () => {
    const { app, db } = shop();
    fakes(db);
    for (const t of ["Glass bowl", "Casserole dish", "Mixing bowl set"]) {
      const id = item(db, t, 30, { brand: "Pyrex" });
      await request(app).patch(`/api/items/${id}`).send({ title: `Pyrex ${t}` }).expect(200);
      db.prepare("UPDATE listings SET views = 250 WHERE item_id = ?").run(id);
    }
    db.prepare("UPDATE item_changes SET at = datetime('now','-5 days')").run();
    item(db, "Pie dish", 20, { brand: "Pyrex" });
    item(db, "Baking dish", 20, { brand: "Corning" });
    const d = buildDigest(db);
    expect(d.body).toMatch(/📈 What works for you: added the brand to the title helped 3 of 3 times\. 2 live items could still use it\./);
    expect((await request(app).get("/api/edit-lessons")).body.top).toMatchObject({ kind: "brand", count: 2 });
  });
});
