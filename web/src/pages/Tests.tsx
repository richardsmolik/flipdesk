import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../api";
import { timeAgo, toast } from "../ui";
import { showVal, statLine, type Test } from "../components/EditTools";

interface Summary { total: number; running: number; done: number; bWon: number; aWon: number; sold: number; avgLiftB: number | null }
interface Overview {
  summary: Summary;
  groups: (Summary & { grp: string; startedAt: string; days: number })[];
  tests: (Test & { itemTitle: string; grp: string | null })[];
  lessons: { tests: number; pairs: { winner: string; loser: string; why: string }[]; patterns: { kind: string; label: string; won: number; tests: number }[] };
  candidates: number;
}
interface BatchResult { grp: string | null; started: { itemId: number; a: string; b: string }[]; skipped: { itemId: number; reason: string }[] }

const lift = (n: number | null) => (n === null ? "" : `, new titles averaged ${n > 0 ? "+" : ""}${n}% views`);

/** Every A/B test in the shop: start title tests on many stale items at once, see results per batch, and what the AI learned. */
export default function Tests() {
  const [o, setO] = useState<Overview | null>(null);
  const [count, setCount] = useState(10);
  const [days, setDays] = useState(7);
  const [busy, setBusy] = useState(false);
  const [last, setLast] = useState<BatchResult | null>(null);
  const load = () => api.get<Overview>("/api/tests").then(setO).catch(() => setO(null));
  useEffect(() => void load(), []);
  if (!o) return <div className="text-zinc-500">Loading…</div>;
  const s = o.summary;
  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-2xl font-semibold">🆎 A/B tests</h1>
        <p className="text-sm text-zinc-400">Two titles (or prices) on the same item, one after the other on every site. FlipDesk keeps whichever did better. Start one on any item page, or many at once here.</p>
      </div>

      <section className="card space-y-3 p-4">
        <h2 className="font-semibold">Test fresh titles on your stalest items</h2>
        <p className="text-sm text-zinc-400">
          The AI writes a title B for each item (using similar titles that sold{o.lessons.tests ? ", and what won your past tests" : ""}). Your current title runs first, then B, and the winner stays. {o.candidates} item{o.candidates === 1 ? "" : "s"} unsold 30+ days.
        </p>
        <div className="flex flex-wrap items-center gap-2 text-sm">
          Test
          <select className="input w-auto py-1" value={count} onChange={(e) => setCount(Number(e.target.value))}>
            {[5, 10, 20].map((n) => <option key={n} value={n}>{n} items</option>)}
          </select>
          for
          <select className="input w-auto py-1" value={days} onChange={(e) => setDays(Number(e.target.value))}>
            {[5, 7, 14].map((n) => <option key={n} value={n}>{n} days each title</option>)}
          </select>
          <button
            className="btn-primary"
            disabled={busy || !o.candidates}
            onClick={async () => {
              setBusy(true);
              try {
                const r = await api.post<BatchResult>("/api/tests/title-batch", { count, days });
                setLast(r);
                toast(r.started.length ? `Started ${r.started.length} title test${r.started.length === 1 ? "" : "s"}.` : "None started; see why below.", r.started.length ? "ok" : "err");
                void load();
              } catch (e) {
                toast((e as Error).message, "err");
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy ? "Writing titles…" : "✨ Start tests"}
          </button>
        </div>
        <p className="text-xs text-zinc-500">Uses one AI call per item (counts toward your AI budget). Items already under test are skipped. Automatic price drops leave tested items alone until their test ends.</p>
        {last && (
          <div className="space-y-1 rounded-md border border-zinc-800 p-2 text-xs">
            {last.started.map((x) => (
              <div key={x.itemId}><Link className="hover:underline" to={`/items/${x.itemId}`}>{x.a}</Link> <span className="text-zinc-500">→ B:</span> {x.b}</div>
            ))}
            {last.skipped.map((x) => <div key={x.itemId} className="text-amber-300">Item {x.itemId}: {x.reason}</div>)}
          </div>
        )}
      </section>

      {s.total > 0 && (
        <section className="card p-4 text-sm">
          <h2 className="font-semibold">Results</h2>
          <p className="mt-1 text-zinc-300">
            {s.done} finished · {s.running} running · B won {s.bWon}, A won {s.aWon}{s.sold ? ` · ${s.sold} sold during a test` : ""}{lift(s.avgLiftB)}
          </p>
          {o.groups.length > 0 && (
            <ul className="mt-2 space-y-1 text-xs text-zinc-400">
              {o.groups.map((g) => (
                <li key={g.grp}>Batch of {g.total} from {timeAgo(g.startedAt)}: {g.done} done{g.running ? `, ${g.running} running` : ""} · B won {g.bWon}, A won {g.aWon}{lift(g.avgLiftB)}</li>
              ))}
            </ul>
          )}
        </section>
      )}

      {o.lessons.tests > 0 && (
        <section className="card p-4 text-sm">
          <h2 className="font-semibold">🧠 What the AI learned from your tests</h2>
          <p className="mt-1 text-xs text-zinc-400">Every new title the AI writes for you (new listings and fresh titles) is shown these winners, so it writes in the style that wins in your shop.</p>
          {o.lessons.patterns.length > 0 && (
            <ul className="mt-2 space-y-0.5">
              {o.lessons.patterns.map((p) => <li key={p.kind}>{p.label}: won {p.won} of {p.tests}</li>)}
            </ul>
          )}
          <ul className="mt-2 space-y-1.5 text-xs">
            {o.lessons.pairs.map((p, i) => (
              <li key={i}><span className="text-green-400">Won:</span> {p.winner}<br /><span className="text-zinc-500">Lost: {p.loser}</span></li>
            ))}
          </ul>
        </section>
      )}

      {o.tests.length > 0 && (
        <section className="card p-4">
          <h2 className="font-semibold">All tests</h2>
          <ul className="mt-2 divide-y divide-zinc-800 text-sm">
            {o.tests.map((t) => (
              <li key={t.id} className="space-y-0.5 py-2">
                <div className="flex flex-wrap justify-between gap-2">
                  <Link className="hover:underline" to={`/items/${t.itemId}`}>{t.itemTitle}</Link>
                  <span className="text-xs text-zinc-500">{t.field} test · {t.phase === "done" ? `ended ${timeAgo(t.endedAt)}` : `running ${t.phase.toUpperCase()}`}</span>
                </div>
                <div className={`text-xs ${t.winner === "a" ? "text-green-400" : "text-zinc-400"}`}>A: {showVal(t.field, t.a)} · {statLine(t.aStats)}</div>
                <div className={`text-xs ${t.winner === "b" ? "text-green-400" : "text-zinc-400"}`}>B: {showVal(t.field, t.b)} · {statLine(t.bStats)}</div>
                {t.note && <div className="text-xs text-zinc-300">{t.note}</div>}
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
