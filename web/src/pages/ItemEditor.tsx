import { FreshTitle, PriceWhy } from "../components/PriceWhy";
import ItemHistory from "../components/ItemHistory";
import { EditTips, ItemTests } from "../components/EditTools";
import { useEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { api, CONDITIONS, money, uploadWithProgress, type Item } from "../api";
import FileThumb from "../components/FileThumb";
import { Modal, MpBadge, QtyBar, timeAgo, toast, useFetch, useMarketplaces } from "../ui";
import VariationsCard from "../components/Variations";
import Lightbox from "../components/Lightbox";
import EbayCheck from "../components/EbayCheck";
import PhotoEditor from "../components/PhotoEditor";
import PhoneUpload from "../components/PhoneUpload";
import Duplicates from "../components/Duplicates";

interface Pushed { marketplace: string; mode: "api" | "extension"; fields: string[]; sendAt?: string }
const MP_NAMES: Record<string, string> = { ebay: "eBay", poshmark: "Poshmark", mercari: "Mercari", depop: "Depop", vinted: "Vinted", grailed: "Grailed", facebook: "Facebook", etsy: "Etsy", shopify: "Shopify", amazon: "Amazon", whatnot: "Whatnot" };
/** "Updating eBay and Etsy now; the extension will walk you through Poshmark." */
function pushedText(p: Pushed[]) {
  const names = (mode: string) => [...new Set(p.filter((x) => x.mode === mode).map((x) => MP_NAMES[x.marketplace] ?? x.marketplace))];
  const later = p.find((x) => x.sendAt)?.sendAt;
  if (later) return `Your live listings get it at ${new Date(later).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })} (edits are sent in batches; “Push changes” sends now).`;
  const api = names("api");
  const ext = names("extension");
  return [api.length && `Updating ${api.join(", ")} now.`, ext.length && `The Chrome extension will walk you through ${ext.join(", ")}.`].filter(Boolean).join(" ");
}

/** What came back with an AI draft: a price corrected for the AI's known lean, and a second AI's price. */
interface AiNotes {
  correction?: { note: string } | null;
  secondOpinion?: { name: string; price: number; quickSale: number; diffPct: number; agree: boolean } | null;
}
function rememberAiNotes(itemId: number, r: AiNotes) {
  if (r.correction || r.secondOpinion) sessionStorage.setItem(`ainotes-${itemId}`, JSON.stringify({ correction: r.correction, secondOpinion: r.secondOpinion }));
  else sessionStorage.removeItem(`ainotes-${itemId}`);
}
function AiNotesBanner({ itemId, tick }: { itemId: number; tick: number }) {
  void tick;
  let n: AiNotes | null = null;
  try {
    n = JSON.parse(sessionStorage.getItem(`ainotes-${itemId}`) ?? "null");
  } catch {
    n = null;
  }
  if (!n) return null;
  const so = n.secondOpinion;
  return (
    <div className="space-y-1 rounded-md border border-zinc-700 bg-zinc-900/60 p-3 text-sm">
      {n.correction && <p>🎯 {n.correction.note}</p>}
      {so && (so.agree ? (
        <p className="text-green-300">✓ Second opinion: {so.name} prices it at ${so.price.toFixed(2)}, within {so.diffPct}% of this price.</p>
      ) : (
        <p className="text-amber-300">⚠️ Second opinion: {so.name} prices it at ${so.price.toFixed(2)} ({so.diffPct}% apart). Worth checking sold comps before listing.</p>
      ))}
      <button className="text-xs text-zinc-500 hover:text-zinc-200" onClick={() => (sessionStorage.removeItem(`ainotes-${itemId}`), location.reload())}>Dismiss</button>
    </div>
  );
}

interface Draft {
  title: string;
  short_title: string;
  description: string;
  brand: string;
  category: string;
  condition: string;
  color: string;
  size: string;
  item_specifics: { name: string; value: string }[];
  keywords: string[];
  flaws: string[];
  verify: string[];
  price: { recommended: number; low: number; high: number; quick_sale: number; confidence: string; reasoning: string };
  best_marketplaces: string[];
}

interface Rec {
  marketplace: string;
  price: number;
  fees: number;
  net: number;
  profit: number;
  marginPct: number;
  fitScore: number;
  reason: string;
}

function applyDraft(d: Draft): Partial<Item> {
  return {
    title: d.title,
    description: d.description,
    brand: d.brand,
    category: d.category,
    condition: d.condition,
    color: d.color,
    size: d.size,
    specifics: Object.fromEntries(d.item_specifics.map((s) => [s.name, s.value])),
    keywords: d.keywords,
    price: d.price.recommended,
    min_price: Math.round(d.price.quick_sale * 0.9 * 100) / 100,
  };
}

// ---------------- New item: photos -> AI -> draft ----------------
function NewItem() {
  const nav = useNavigate();
  const [files, setFiles] = useState<File[]>([]);
  const [hint, setHint] = useState("");
  const [cost, setCost] = useState("");
  const [qty, setQty] = useState("1");
  const [busy, setBusy] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);

  const create = async (useAi: boolean) => {
    try {
      setBusy("Creating item…");
      const units = Math.max(1, Number(qty) || 1);
      const item = await api.post<Item>("/api/items", { cost: Number(cost) || 0, quantity: units, quantity_purchased: units, notes: hint });
      if (files.length) {
        const fd = new FormData();
        files.forEach((f) => fd.append("photos", f));
        await uploadWithProgress(`/api/items/${item.id}/photos`, fd, (pct) => setBusy(`Uploading photos ${pct}%`));
      }
      if (useAi) {
        setBusy("AI is writing your listing…");
        const fd = new FormData();
        fd.append("itemId", String(item.id));
        if (hint) fd.append("hint", hint);
        if (cost) fd.append("cost", cost);
        const r = await api.post<{ draft: Draft; demo: boolean } & AiNotes>("/api/ai/generate", fd);
        await api.patch(`/api/items/${item.id}`, applyDraft(r.draft));
        sessionStorage.setItem(`draft-${item.id}`, JSON.stringify(r.draft));
        rememberAiNotes(item.id, r);
        toast(r.demo ? "Demo draft created - add an AI key in Settings → AI for real AI" : "Listing written - review and crosslist");
      }
      nav(`/items/${item.id}`);
    } catch (e) {
      toast((e as Error).message, "err");
      setBusy(null);
    }
  };

  return (
    <div className="mx-auto max-w-2xl space-y-5">
      <div>
        <h1 className="text-2xl font-semibold">New listing</h1>
        <p className="text-sm text-zinc-400">Drop your photos. AI writes the title, description, item specifics and a price - you review and crosslist in one click.</p>
      </div>
      <div
        className="card flex min-h-48 cursor-pointer flex-col items-center justify-center gap-2 border-dashed p-6 text-center hover:border-brand"
        onClick={() => input.current?.click()}
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault();
          setFiles((f) => [...f, ...Array.from(e.dataTransfer.files).filter((x) => x.type.startsWith("image/") || /\.(heic|heif)$/i.test(x.name))]);
        }}
      >
        <input ref={input} type="file" accept="image/*,.heic,.heif" multiple hidden onChange={(e) => setFiles((f) => [...f, ...Array.from(e.target.files ?? [])])} />
        {files.length ? (
          <div className="grid grid-cols-4 gap-2">
            {files.map((f, i) => (
              <div
                key={`${f.name}-${f.size}-${i}`}
                className="group relative cursor-grab"
                draggable
                onClick={(e) => e.stopPropagation()}
                onDragStart={(e) => (e.stopPropagation(), e.dataTransfer.setData("text/fd-photo", String(i)))}
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  const from = Number(e.dataTransfer.getData("text/fd-photo"));
                  if (Number.isNaN(from) || e.dataTransfer.files.length) return;
                  e.preventDefault();
                  e.stopPropagation();
                  setFiles((fs) => {
                    const next = [...fs];
                    const [m] = next.splice(from, 1);
                    next.splice(i, 0, m);
                    return next;
                  });
                }}
              >
                <FileThumb file={f} className="h-24 w-24" />
                {i === 0 && <span className="absolute left-1 top-1 rounded bg-black/70 px-1 text-[10px]">Cover</span>}
                <button className="absolute right-1 top-1 hidden rounded bg-black/70 px-1 text-xs group-hover:block" aria-label={`Remove ${f.name}`} onClick={(e) => (e.stopPropagation(), setFiles((fs) => fs.filter((_, k) => k !== i)))}>✕</button>
              </div>
            ))}
          </div>
        ) : (
          <>
            <div className="text-4xl">📸</div>
            <div className="text-sm text-zinc-300">Drag photos here or click to choose</div>
            <div className="text-xs text-zinc-500">Front, back, tags/labels, flaws. Up to 8 are read by the AI. iPhone photos are fine.</div>
          </>
        )}
      </div>
      <div>
        <label className="label">Notes for the AI (optional)</label>
        <input className="input" placeholder='e.g. "size L, small stain on cuff, smoke-free home"' value={hint} onChange={(e) => setHint(e.target.value)} />
      </div>
      <div className="grid grid-cols-2 gap-3">
        <div>
          <label className="label">What you paid per unit</label>
          <input className="input" type="number" step="0.01" placeholder="0.00" value={cost} onChange={(e) => setCost(e.target.value)} />
        </div>
        <div>
          <label className="label">Units purchased</label>
          <input className="input" type="number" min={1} value={qty} onChange={(e) => setQty(e.target.value)} />
        </div>
      </div>
      <div className="flex gap-2">
        <button className="btn-primary flex-1" disabled={!!busy || (!files.length && !hint)} onClick={() => create(true)}>
          {busy ?? "✨ Generate listing with AI"}
        </button>
        <button className="btn-ghost" disabled={!!busy} onClick={() => create(false)}>Fill in manually</button>
        <button
          className="btn-ghost"
          disabled={!!busy}
          title="Take the photos with your phone"
          onClick={async () => {
            const units = Math.max(1, Number(qty) || 1);
            const item = await api.post<Item>("/api/items", { cost: Number(cost) || 0, quantity: units, quantity_purchased: units, notes: hint });
            nav(`/items/${item.id}?phone=1`);
          }}
        >
          📱 Use phone
        </button>
      </div>
    </div>
  );
}

// ---------------- Existing item ----------------
export default function ItemEditor() {
  const { id } = useParams();
  if (!id) return <NewItem />;
  return <EditItem id={Number(id)} />;
}

function EditItem({ id }: { id: number }) {
  const nav = useNavigate();
  const { data: item, reload, setData } = useFetch<Item>(`/api/items/${id}`);
  const [form, setForm] = useState<Partial<Item>>({});
  const [draft, setDraft] = useState<Draft | null>(() => JSON.parse(sessionStorage.getItem(`draft-${id}`) ?? "null"));
  const [busy, setBusy] = useState<string | null>(null);
  const [notesTick, setNotesTick] = useState(0);
  const [modal, setModal] = useState<null | "sold" | "restock" | "comps">(null);
  const { byId } = useMarketplaces();
  const shipping = 0;
  const { data: recs, reload: reloadRecs } = useFetch<Rec[]>(`/api/items/${id}/recommend?shipping=${shipping}`, [item?.price, item?.cost]);
  const [picked, setPicked] = useState<string[]>([]);
  const { data: ob } = useFetch<{ defaultMarketplaces: string[] }>("/api/onboarding");
  const photoInput = useRef<HTMLInputElement>(null);
  const [viewPhoto, setViewPhoto] = useState<number | null>(null);
  const [editPhoto, setEditPhoto] = useState<number | null>(null);
  const [uploadPct, setUploadPct] = useState<number | null>(null);
  const [phone, setPhone] = useState(() => new URLSearchParams(location.search).get("phone") === "1");
  const [dragFrom, setDragFrom] = useState<number | null>(null);
  const { data: priceAdvice } = useFetch<{ action: string; pct: number; newPrice: number | null; reason: string; confidence: string; basis: string }>(item?.status === "active" ? `/api/items/${id}/price-advice` : null, [item?.price, item?.status]);
  const { data: lotParts } = useFetch<{ itemId: number; quantity: number; sku: string; title: string; price: number; available: number }[]>(`/api/items/${id}/bundle`, [item?.quantity]);

  useEffect(() => {
    if (item) setForm(item);
  }, [item]);
  // AI notes written in the background (phone / Shoot mode) live on the server.
  useEffect(() => {
    if (draft || !item?.title) return;
    api.get<{ draft: Draft | null }>(`/api/items/${id}/ai-status`).then((r) => r.draft && setDraft(r.draft)).catch(() => {});
  }, [id, item?.title]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (recs && ob && !picked.length) {
      const live = new Set(item?.listings.filter((l) => ["active", "queued"].includes(l.status)).map((l) => l.marketplace));
      // Your own sites (from the welcome questions) first; otherwise the AI's / fee ranking's picks.
      const mine = ob?.defaultMarketplaces?.length ? ob.defaultMarketplaces : null;
      setPicked((mine ?? draft?.best_marketplaces ?? recs.slice(0, 4).map((r) => r.marketplace)).filter((m) => !live.has(m)).slice(0, mine ? 11 : 4));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recs, ob]);

  // Cmd/Ctrl+S (see Shortcuts) saves this item.
  const saveRef = useRef<(() => unknown) | null>(null);
  useEffect(() => {
    const onSave = (e: Event) => {
      if (!saveRef.current) return;
      e.preventDefault();
      void saveRef.current();
    };
    window.addEventListener("fd-save", onSave);
    return () => window.removeEventListener("fd-save", onSave);
  }, []);

  if (!item) return <div className="text-zinc-500">Loading…</div>;
  const set = <K extends keyof Item>(k: K, v: Item[K]) => setForm((f) => ({ ...f, [k]: v }));
  const dirty = JSON.stringify(form) !== JSON.stringify(item);

  const save = async () => {
    const { title, description, brand, category, condition, color, size, specifics, keywords, cost, price, min_price, quantity, quantity_purchased, weight_oz, location, source, notes } = form;
    const r = await api.patch<Item & { pushed?: Pushed[] }>(`/api/items/${id}`, { title, description, brand, category, condition, color, size, specifics, keywords, cost, price, min_price, quantity, quantity_purchased, weight_oz, location, source, notes });
    setData(r);
    reloadRecs();
    toast(r.pushed?.length ? `Saved. ${pushedText(r.pushed)}` : "Saved");
    return r;
  };
  saveRef.current = dirty ? save : () => toast("Nothing to save");

  const regenerate = async () => {
    setBusy("AI is rewriting…");
    try {
      const fd = new FormData();
      fd.append("itemId", String(id));
      if (form.notes) fd.append("hint", form.notes);
      if (form.cost) fd.append("cost", String(form.cost));
      const r = await api.post<{ draft: Draft; demo: boolean } & AiNotes>("/api/ai/generate", fd);
      rememberAiNotes(Number(id), r);
      setNotesTick((n) => n + 1);
      setDraft(r.draft);
      sessionStorage.setItem(`draft-${id}`, JSON.stringify(r.draft));
      setForm((f) => ({ ...f, ...applyDraft(r.draft) }));
      toast("New draft applied - review, then Save");
    } catch (e) {
      toast((e as Error).message, "err");
    } finally {
      setBusy(null);
    }
  };

  const doCrosslist = async () => {
    if (dirty) await save();
    setBusy("Crosslisting…");
    try {
      const r = await api.post<{ queued: unknown[]; item: Item }>(`/api/items/${id}/crosslist`, { marketplaces: picked });
      setData(r.item);
      setPicked([]);
      toast(`Sent to ${r.queued.length} marketplace(s). API sites post instantly; the rest post via the extension.`);
    } catch (e) {
      toast((e as Error).message, "err");
    } finally {
      setBusy(null);
    }
  };

  const listingFor = (m: string) => item.listings.find((l) => l.marketplace === m);
  const specifics = Object.entries(form.specifics ?? {});

  return (
    <div className="space-y-5">
      <AiNotesBanner itemId={id} tick={notesTick} />
      {(() => {
        const listed = item.listings.map((l) => l.listed_at).filter((x): x is string => Boolean(x)).sort()[0] ?? item.created_at;
        const days = (Date.now() - Date.parse(listed.includes("T") ? listed : listed.replace(" ", "T") + "Z")) / 86400_000;
        return item.status === "active" && days >= 30 ? <FreshTitle itemId={id} onApplied={(t) => (setForm((f) => ({ ...f, title: t })), reload())} /> : null;
      })()}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <Link to="/inventory" className="text-xs text-zinc-500 hover:text-zinc-300">← Inventory</Link>
          <h1 className="mt-1 max-w-3xl text-xl font-semibold">{form.title || "Untitled draft"}</h1>
          <div className="text-xs text-zinc-500">{item.sku} · {item.status} · updated {timeAgo(item.updated_at)}</div>
        </div>
        <div className="flex flex-wrap gap-2">
          <button className="btn-ghost" onClick={regenerate} disabled={!!busy}>✨ {busy?.startsWith("AI") ? busy : "AI rewrite"}</button>
          {item.quantity > 0 && <button className="btn-ghost" onClick={() => setModal("sold")}>💵 Mark sold</button>}
          <button className="btn-primary" disabled={!dirty} onClick={save}>Save</button>
        </div>
      </div>

      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_380px]">
        <div className="space-y-5">
          {/* Photos */}
          <div className="card p-4">
            <div className="mb-2 flex items-center justify-between">
              <h2 className="text-sm font-semibold">Photos ({item.photos.length})</h2>
              <span className="flex gap-3">
                <button className="text-xs text-brand hover:underline" onClick={() => setPhone(true)}>📱 From phone</button>
                <button className="text-xs text-brand hover:underline" onClick={() => photoInput.current?.click()}>+ Add photos</button>
              </span>
              <input
                ref={photoInput}
                type="file"
                multiple
                accept="image/*,.heic,.heif"
                hidden
                onChange={async (e) => {
                  const fd = new FormData();
                  Array.from(e.target.files ?? []).forEach((f) => fd.append("photos", f));
                  e.target.value = "";
                  try {
                    setUploadPct(0);
                    const r = await uploadWithProgress<Item & { skippedUploads?: string[] }>(`/api/items/${id}/photos`, fd, setUploadPct);
                    setData(r);
                    if (r.skippedUploads?.length) toast(`Skipped (not a readable photo): ${r.skippedUploads.join(", ")}`, "err");
                  } catch (x) {
                    toast((x as Error).message, "err");
                  } finally {
                    setUploadPct(null);
                  }
                }}
              />
            </div>
            <div className="flex flex-wrap gap-2">
              {uploadPct !== null && (
                <div className="w-full">
                  <div className="mb-1 text-xs text-zinc-400">Uploading… {uploadPct}%{uploadPct === 100 ? " (processing)" : ""}</div>
                  <div className="h-1 rounded bg-zinc-800"><div className="h-1 rounded bg-brand transition-all" style={{ width: `${uploadPct}%` }} /></div>
                </div>
              )}
              {item.photos.map((p, i) => (
                <div
                  key={p.id}
                  className={`group relative ${dragFrom === i ? "opacity-40" : ""}`}
                  draggable
                  onDragStart={() => setDragFrom(i)}
                  onDragEnd={() => setDragFrom(null)}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={async () => {
                    if (dragFrom === null || dragFrom === i) return;
                    const ids = item.photos.map((x) => x.id);
                    const [m] = ids.splice(dragFrom, 1);
                    ids.splice(i, 0, m);
                    setDragFrom(null);
                    setData(await api.post<Item>(`/api/items/${id}/photos/order`, { ids }));
                  }}
                  title="Drag to reorder - the first photo is the cover"
                >
                  <button onClick={() => setViewPhoto(i)} aria-label={`View photo ${i + 1}`}>
                    <img src={p.url} alt="" className="h-24 w-24 rounded-md object-cover" />
                  </button>
                  {i === 0 && <span className="absolute left-1 top-1 rounded bg-black/70 px-1 text-[10px]">Cover</span>}
                  <button className="absolute bottom-1 right-1 rounded bg-black/70 px-1.5 py-0.5 text-[10px] hover:bg-brand" onClick={() => setEditPhoto(p.id)} aria-label={`Edit photo ${i + 1}`}>✏️ Edit</button>
                  <button className="absolute right-1 top-1 hidden rounded bg-black/70 px-1 text-xs group-hover:block" onClick={async () => (await api.del(`/api/photos/${p.id}`), reload())} aria-label="Remove photo">✕</button>
                  {i > 0 && (
                    <button
                      className="absolute bottom-1 left-1 hidden rounded bg-black/70 px-1 text-[10px] group-hover:block"
                      onClick={async () => {
                        const ids = item.photos.map((x) => x.id);
                        ids.splice(i, 1);
                        ids.unshift(p.id);
                        setData(await api.post<Item>(`/api/items/${id}/photos/order`, { ids }));
                      }}
                    >
                      Make cover
                    </button>
                  )}
                </div>
              ))}
            </div>
          </div>

          <Duplicates itemId={id} refreshKey={`${item.photos.length}-${item.title}`} />

          {!!lotParts?.length && (
            <div className="card p-4 text-sm">
              <h2 className="mb-2 font-semibold">🎁 This lot includes</h2>
              <ul className="divide-y divide-zinc-800">
                {lotParts.map((p) => (
                  <li key={p.itemId} className="flex items-center justify-between py-1.5">
                    <Link to={`/items/${p.itemId}`} className="truncate hover:underline">{p.quantity > 1 ? `${p.quantity}x ` : ""}{p.title}</Link>
                    <span className={`shrink-0 text-xs ${p.available >= p.quantity ? "text-zinc-400" : "text-red-400"}`}>{p.available} left · {money(p.price)}</span>
                  </li>
                ))}
              </ul>
              <p className="mt-2 text-[11px] text-zinc-500">If this lot sells, each item above is delisted everywhere. If any item sells on its own, this lot is delisted.</p>
            </div>
          )}

          {draft && (draft.flaws.length > 0 || draft.verify.length > 0 || draft.price) && (
            <div className="card border-blue-900/70 p-4 text-sm">
              <h2 className="mb-2 font-semibold text-blue-200">✨ AI notes</h2>
              {draft.verify.length > 0 && (
                <div className="mb-2">
                  <div className="text-xs uppercase tracking-wide text-amber-300">Check before listing</div>
                  <ul className="ml-4 list-disc text-zinc-300">{draft.verify.map((v) => <li key={v}>{v}</li>)}</ul>
                </div>
              )}
              {draft.flaws.length > 0 && (
                <div className="mb-2">
                  <div className="text-xs uppercase tracking-wide text-red-300">Flaws spotted (disclosed in description)</div>
                  <ul className="ml-4 list-disc text-zinc-300">{draft.flaws.map((v) => <li key={v}>{v}</li>)}</ul>
                </div>
              )}
              <div className="text-zinc-400">
                Price range {money(draft.price.low)}-{money(draft.price.high)} · quick sale {money(draft.price.quick_sale)} · confidence {draft.price.confidence}. {draft.price.reasoning}
              </div>
            </div>
          )}

          {/* Listing details */}
          <div className="card space-y-4 p-4">
            <div>
              <div className="flex justify-between">
                <label className="label">Title</label>
                <span className={`text-xs ${(form.title?.length ?? 0) > 80 ? "text-red-400" : "text-zinc-500"}`}>{form.title?.length ?? 0}/80 (eBay)</span>
              </div>
              <input className="input" value={form.title ?? ""} onChange={(e) => set("title", e.target.value)} />
            </div>
            <div>
              <label className="label">Description</label>
              <textarea className="input min-h-40 font-mono text-[13px]" value={form.description ?? ""} onChange={(e) => set("description", e.target.value)} />
            </div>
            <div className="grid grid-cols-2 gap-3 md:grid-cols-3">
              <div><label className="label">Brand</label><input className="input" value={form.brand ?? ""} onChange={(e) => set("brand", e.target.value)} /></div>
              <div className="md:col-span-2"><label className="label">Category</label><input className="input" value={form.category ?? ""} onChange={(e) => set("category", e.target.value)} /></div>
              <div>
                <label className="label">Condition</label>
                <select className="input" value={form.condition} onChange={(e) => set("condition", e.target.value)}>
                  {Object.entries(CONDITIONS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                </select>
              </div>
              <div><label className="label">Color</label><input className="input" value={form.color ?? ""} onChange={(e) => set("color", e.target.value)} /></div>
              <div><label className="label">Size</label><input className="input" value={form.size ?? ""} onChange={(e) => set("size", e.target.value)} /></div>
            </div>
            <div>
              <label className="label">Item specifics</label>
              <div className="grid gap-2 md:grid-cols-2">
                {specifics.map(([k, v]) => (
                  <div key={k} className="flex gap-1">
                    <input className="input w-2/5" value={k} readOnly />
                    <input className="input" value={v} onChange={(e) => set("specifics", { ...form.specifics, [k]: e.target.value })} />
                    <button className="px-2 text-zinc-500 hover:text-red-400" aria-label={`Remove ${k}`} onClick={() => { const s = { ...form.specifics }; delete s[k]; set("specifics", s); }}>✕</button>
                  </div>
                ))}
                <button className="btn-ghost text-xs" onClick={() => { const k = prompt("Specific name (e.g. Material)"); if (k) set("specifics", { ...form.specifics, [k]: "" }); }}>+ Add specific</button>
              </div>
            </div>
            <div>
              <label className="label">Keywords / tags</label>
              <input className="input" value={(form.keywords ?? []).join(", ")} onChange={(e) => set("keywords", e.target.value.split(",").map((s) => s.trim()).filter(Boolean))} />
            </div>
          </div>
        </div>

        {/* Right column */}
        <div className="space-y-5">
          <div className="card space-y-3 p-4">
            <h2 className="text-sm font-semibold">Quantity</h2>
            {item.variations.length === 0 && (
              <>
                <QtyBar purchased={form.quantity_purchased ?? 0} sold={item.quantity_sold} left={form.quantity ?? 0} />
                <div className="grid grid-cols-3 gap-2">
                  <div>
                    <label className="label">Purchased</label>
                    <input className="input" type="number" min={0} value={form.quantity_purchased ?? 0} onChange={(e) => set("quantity_purchased", Number(e.target.value))} />
                  </div>
                  <div>
                    <label className="label">Sold</label>
                    <input className="input opacity-70" value={item.quantity_sold} readOnly title="Counted from recorded sales" />
                  </div>
                  <div>
                    <label className="label">Left</label>
                    <input className="input" type="number" min={0} value={form.quantity ?? 0} onChange={(e) => set("quantity", Number(e.target.value))} />
                  </div>
                </div>
              </>
            )}
            <VariationsCard item={item} onSaved={setData} />
            <button className="btn-ghost w-full" onClick={() => setModal("restock")}>📦 Restock (bought more)</button>
            <p className="text-[11px] text-zinc-500">When a unit sells, the new count syncs to every site. Sites that only allow quantity 1 (Mercari, Vinted, Grailed, Facebook) get relisted automatically while units remain.</p>
          </div>

          <div className="card space-y-3 p-4">
            <div className="flex items-center justify-between">
              <h2 className="text-sm font-semibold">Pricing</h2>
              <button className="text-xs text-brand hover:underline" onClick={() => setModal("comps")}>🔎 Research comps</button>
            </div>
            <div className="grid grid-cols-3 gap-2">
              <div><label className="label">Price</label><input className="input" type="number" step="0.01" value={form.price ?? 0} onChange={(e) => set("price", Number(e.target.value))} /></div>
              <div><label className="label">Floor</label><input className="input" type="number" step="0.01" value={form.min_price ?? ""} placeholder="min" onChange={(e) => set("min_price", e.target.value === "" ? null : Number(e.target.value))} /></div>
              <div><label className="label">Cost/unit</label><input className="input" type="number" step="0.01" value={form.cost ?? 0} onChange={(e) => set("cost", Number(e.target.value))} /></div>
            </div>
            <PriceWhy itemId={id} currentPrice={item.price} />
            {priceAdvice && (
              <div className="rounded-md border border-zinc-800 bg-zinc-950 p-2 text-xs" title={`Based on ${priceAdvice.basis} · confidence ${priceAdvice.confidence}`}>
                <div className="text-zinc-300">💡 {priceAdvice.reason}</div>
                <div className="mt-1 flex items-center justify-between text-[11px] text-zinc-500">
                  <span>From {priceAdvice.basis}</span>
                  {priceAdvice.newPrice && (priceAdvice.action === "drop" || priceAdvice.action === "small_drop") && (
                    <button className="text-brand hover:underline" onClick={() => set("price", priceAdvice.newPrice!)}>Use {money(priceAdvice.newPrice)}</button>
                  )}
                </div>
              </div>
            )}
            <div className="grid grid-cols-2 gap-2">
              <div><label className="label">Bin / location</label><input className="input" value={form.location ?? ""} onChange={(e) => set("location", e.target.value)} /></div>
              <div><label className="label">Weight (oz)</label><input className="input" type="number" value={form.weight_oz ?? ""} onChange={(e) => set("weight_oz", e.target.value === "" ? null : Number(e.target.value))} /></div>
            </div>
          </div>

          <div className="card p-4">
            <div className="mb-2 flex items-center justify-between">
              <h2 className="text-sm font-semibold">Marketplaces</h2>
              <span className="text-[11px] text-zinc-500">profit per unit at {money(item.price)}</span>
            </div>
            <ul className="divide-y divide-zinc-800">
              {recs?.map((r, i) => {
                const all = item.listings.filter((x) => x.marketplace === r.marketplace);
                const liveAll = all.filter((x) => ["active", "queued", "ending"].includes(x.status));
                const l = liveAll[0] ?? listingFor(r.marketplace);
                const live = liveAll.length > 0;
                return (
                  <li key={r.marketplace} className="flex items-center gap-2 py-2 text-sm">
                    <input
                      type="checkbox"
                      disabled={!!live || item.quantity < 1}
                      checked={picked.includes(r.marketplace)}
                      onChange={() => setPicked((p) => (p.includes(r.marketplace) ? p.filter((x) => x !== r.marketplace) : [...p, r.marketplace]))}
                      aria-label={`Select ${r.marketplace}`}
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <MpBadge id={r.marketplace} mp={byId[r.marketplace]} status={l?.status} />
                        {i < 3 && !live && <span className="text-[10px] text-blue-300">top pick</span>}
                        {liveAll.length > 1 && <span className="text-[10px] text-zinc-400">{liveAll.length} listings (1 per option)</span>}
                      </div>
                      <div className="truncate text-[11px] text-zinc-500" title={r.reason}>{l?.error ? <span className="text-red-400">{l.error}</span> : r.reason}</div>
                    </div>
                    <div className="text-right tabular-nums">
                      <div className={r.profit >= 0 ? "text-zinc-100" : "text-red-400"}>{money(r.profit)}</div>
                      <div className="text-[10px] text-zinc-500">fees {money(r.fees)}</div>
                    </div>
                    {live && l && (
                      <div className="flex flex-col items-end gap-0.5">
                        {l.url && <a href={l.url} target="_blank" rel="noreferrer" className="text-[11px] text-brand hover:underline">view</a>}
                        <button
                          className="text-[11px] text-zinc-500 hover:text-red-400"
                          onClick={async () => {
                            let last: Item | null = null;
                            for (const x of liveAll) last = await api.post<Item>(`/api/listings/${x.id}/delist`);
                            if (last) setData(last);
                          }}
                        >
                          end{liveAll.length > 1 ? " all" : ""}
                        </button>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
            {picked.includes("ebay") && (
              <div className="mt-3">
                <EbayCheck itemId={id} specifics={form.specifics ?? {}} refreshKey={item.updated_at} onSet={(k, v) => set("specifics", { ...form.specifics, [k]: v })} />
              </div>
            )}
            <button className="btn-primary mt-3 w-full" disabled={!picked.length || !!busy || item.quantity < 1} onClick={doCrosslist}>
              {item.quantity < 1 ? "No units left - restock first" : busy === "Crosslisting…" ? busy : `🔁 Crosslist to ${picked.length} site${picked.length === 1 ? "" : "s"}`}
            </button>
          </div>

          {item.listings.some((l) => l.status === "active") && (
            <button
              className="btn-ghost w-full text-sm"
              disabled={!!busy || dirty}
              title={dirty ? "Save first" : "Send title, description, price, details and photos to every live listing"}
              onClick={async () => {
                const r = await api.post<{ pushed: Pushed[]; item: Item }>(`/api/items/${id}/push`);
                setData(r.item);
                toast(r.pushed.length ? pushedText(r.pushed) : "Nothing live to update");
              }}
            >
              ⤴️ Push changes to live listings
            </button>
          )}

          <EditTips itemId={id} />
          <ItemTests itemId={id} live={item.listings.some((l) => l.status === "active")} title={item.title} price={item.price} onChanged={() => void reload()} />
          <ItemHistory itemId={id} onChanged={() => void reload()} />

          <button className="w-full text-xs text-zinc-600 hover:text-red-400" onClick={async () => { if (confirm("Delete this item and its listing records?")) { await api.del(`/api/items/${id}`); nav("/inventory"); } }}>
            Delete item
          </button>
        </div>
      </div>

      {phone && <PhoneUpload item={item} onClose={() => (setPhone(false), history.replaceState(null, "", location.pathname))} onPhotos={setData} />}
      {editPhoto !== null && item.photos.some((p) => p.id === editPhoto) && <PhotoEditor item={item} photoId={editPhoto} onClose={() => setEditPhoto(null)} onSaved={setData} />}
      {viewPhoto !== null && <Lightbox item={item} start={viewPhoto} onClose={() => setViewPhoto(null)} />}
      <SoldModal open={modal === "sold"} item={item} onClose={() => setModal(null)} onDone={(i) => (setData(i), setModal(null))} />
      <RestockModal open={modal === "restock"} item={item} onClose={() => setModal(null)} onDone={(i) => (setData(i), setModal(null))} />
      <CompsModal open={modal === "comps"} query={[form.brand, form.title].filter(Boolean).join(" ").slice(0, 80)} onClose={() => setModal(null)} onUse={(p) => (set("price", p), setModal(null))} />
    </div>
  );
}

function SoldModal({ open, item, onClose, onDone }: { open: boolean; item: Item; onClose: () => void; onDone: (i: Item) => void }) {
  const { marketplaces } = useMarketplaces();
  const live = item.listings.filter((l) => l.status === "active").map((l) => l.marketplace);
  const [m, setM] = useState(live[0] ?? "ebay");
  const [qty, setQty] = useState(1);
  const inStock = item.variations.filter((v) => v.quantity > 0);
  const [variationId, setVariationId] = useState<number | undefined>(inStock[0]?.id);
  const [price, setPrice] = useState(item.price);
  const [shipCharged, setShipCharged] = useState(0);
  const [shipCost, setShipCost] = useState(0);
  return (
    <Modal open={open} onClose={onClose} title="Record a sale">
      <div className="grid grid-cols-2 gap-3">
        <div className="col-span-2">
          <label className="label">Sold on</label>
          <select className="input" value={m} onChange={(e) => setM(e.target.value)}>
            {marketplaces.map((x) => <option key={x.id} value={x.id}>{x.name}{live.includes(x.id) ? " (listed)" : ""}</option>)}
          </select>
        </div>
        {item.variations.length > 0 && (
          <div className="col-span-2">
            <label className="label">Which one sold?</label>
            <select className="input" value={variationId} onChange={(e) => setVariationId(Number(e.target.value))}>
              {item.variations.map((v) => <option key={v.id} value={v.id}>{v.name} - {v.quantity} left</option>)}
            </select>
          </div>
        )}
        <div><label className="label">Units sold</label><input className="input" type="number" min={1} max={item.quantity} value={qty} onChange={(e) => (setQty(Number(e.target.value)), setPrice(item.price * Number(e.target.value)))} /></div>
        <div><label className="label">Total sale price</label><input className="input" type="number" step="0.01" value={price} onChange={(e) => setPrice(Number(e.target.value))} /></div>
        <div><label className="label">Shipping buyer paid</label><input className="input" type="number" step="0.01" value={shipCharged} onChange={(e) => setShipCharged(Number(e.target.value))} /></div>
        <div><label className="label">Your label cost</label><input className="input" type="number" step="0.01" value={shipCost} onChange={(e) => setShipCost(Number(e.target.value))} /></div>
      </div>
      <p className="mt-3 text-xs text-zinc-500">
        {item.quantity - qty <= 0 ? "That's the last unit - FlipDesk will delist it everywhere else." : `${item.quantity - qty} unit(s) will remain; quantities sync on every site.`}
      </p>
      <button
        className="btn-primary mt-4 w-full"
        onClick={async () => {
          try {
            const r = await api.post<{ profit: number; item: Item; delisted: string[]; oversold?: boolean }>(`/api/items/${item.id}/sold`, { marketplace: m, salePrice: price, quantity: qty, variationId, shippingCharged: shipCharged, shippingCost: shipCost });
            if (r.oversold) toast("Oversold! See the alert on the dashboard - a buyer message is drafted for you.", "err");
            else toast(`Sale recorded - profit ${money(r.profit)}${r.delisted?.length ? `; delisting from ${r.delisted.length} site(s)` : ""}`);
            onDone(r.item);
          } catch (e) {
            toast((e as Error).message, "err");
          }
        }}
      >
        Record sale
      </button>
    </Modal>
  );
}

function RestockModal({ open, item, onClose, onDone }: { open: boolean; item: Item; onClose: () => void; onDone: (i: Item) => void }) {
  const [units, setUnits] = useState(1);
  const [unitCost, setUnitCost] = useState(item.cost);
  const [variationId, setVariationId] = useState<number | undefined>(item.variations[0]?.id);
  const avg = (item.cost * item.quantity + unitCost * units) / Math.max(1, item.quantity + units);
  return (
    <Modal open={open} onClose={onClose} title="Restock">
      {item.variations.length > 0 && (
        <div className="mb-3">
          <label className="label">Which option?</label>
          <select className="input" value={variationId} onChange={(e) => setVariationId(Number(e.target.value))}>
            {item.variations.map((v) => <option key={v.id} value={v.id}>{v.name} - {v.quantity} left</option>)}
          </select>
        </div>
      )}
      <div className="grid grid-cols-2 gap-3">
        <div><label className="label">Units bought</label><input className="input" type="number" min={1} value={units} onChange={(e) => setUnits(Number(e.target.value))} /></div>
        <div><label className="label">Cost per unit</label><input className="input" type="number" step="0.01" value={unitCost} onChange={(e) => setUnitCost(Number(e.target.value))} /></div>
      </div>
      <p className="mt-3 text-sm text-zinc-400">
        {item.quantity} → <span className="text-zinc-100">{item.quantity + units}</span> left · average cost becomes <span className="text-zinc-100">{money(Math.round(avg * 100) / 100)}</span>/unit
      </p>
      <button className="btn-primary mt-4 w-full" onClick={async () => { const i = await api.post<Item>(`/api/items/${item.id}/restock`, { units, unitCost, variationId }); toast(`Restocked +${units}`); onDone(i); }}>
        Add {units} unit(s)
      </button>
    </Modal>
  );
}

interface PriceResearch {
  demo: boolean;
  sources: string[];
  demand: { soldUnits: number; activeListings: number; sellThrough: number | null } | null;
  comps: { title: string; price: number; sold: boolean; url?: string; source: string }[];
  soldStats: { median: number; p25: number; p75: number; count: number } | null;
  activeStats: { median: number; count: number } | null;
  suggestion: { recommended: number; quickSale: number; stretch: number } | null;
}

function CompsModal({ open, query, onClose, onUse }: { open: boolean; query: string; onClose: () => void; onUse: (p: number) => void }) {
  const [q, setQ] = useState(query);
  const [r, setR] = useState<PriceResearch | null>(null);
  useEffect(() => {
    if (open) {
      setQ(query);
      setR(null);
      if (query) api.get<PriceResearch>(`/api/pricing?q=${encodeURIComponent(query)}`).then(setR);
    }
  }, [open, query]);
  return (
    <Modal open={open} onClose={onClose} title="Price research">
      <form className="flex gap-2" onSubmit={(e) => (e.preventDefault(), api.get<PriceResearch>(`/api/pricing?q=${encodeURIComponent(q)}`).then(setR))}>
        <input className="input" value={q} onChange={(e) => setQ(e.target.value)} />
        <button className="btn-ghost">Search</button>
      </form>
      {r && (
        <div className="mt-3 space-y-3 text-sm">
          {r.demo && <div className="rounded border border-amber-900 bg-amber-950/40 px-2 py-1 text-xs text-amber-200">Demo comps. Import Terapeak data (Power tools page) or add eBay API keys for real prices.</div>}
          {!r.demo && <div className="text-xs text-zinc-500">Sources: {r.sources.map((x) => (x === "sold-library" ? "your sold data" : x === "ebay-active" ? "eBay active listings" : x)).join(" + ")}{r.demand ? ` · ${r.demand.soldUnits} sold${r.demand.sellThrough !== null ? ` · ${r.demand.sellThrough}% sell-through` : ""}` : ""}</div>}
          {r.suggestion && (
            <div className="grid grid-cols-3 gap-2 text-center">
              {([["Quick sale", r.suggestion.quickSale], ["Recommended", r.suggestion.recommended], ["Stretch", r.suggestion.stretch]] as const).map(([l, v]) => (
                <button key={l} className="card p-2 hover:border-brand" onClick={() => onUse(v)}>
                  <div className="text-[11px] text-zinc-500">{l}</div>
                  <div className="font-semibold tabular-nums">{money(v)}</div>
                </button>
              ))}
            </div>
          )}
          <ul className="max-h-60 divide-y divide-zinc-800 overflow-auto">
            {r.comps.map((c, i) => (
              <li key={i} className="flex justify-between gap-2 py-1.5">
                <span className="truncate text-zinc-300">{c.url ? <a href={c.url} target="_blank" rel="noreferrer" className="hover:underline">{c.title}</a> : c.title}</span>
                <span className="shrink-0 tabular-nums">{c.sold ? <span className="mr-1 text-[10px] text-green-400">SOLD</span> : <span className="mr-1 text-[10px] text-zinc-500">ACTIVE</span>}{money(c.price)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </Modal>
  );
}
