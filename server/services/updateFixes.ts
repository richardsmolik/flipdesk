/**
 * Fix-it suggestions for updates a marketplace refused. Reads the site's error message and, where the fix is
 * clear, offers it as one tap (remove a banned word, trim the title to 80 characters, fill an item detail you
 * already have, take links out of the description). Otherwise it says what to do (reconnect, wait, relist).
 */
import type { Item } from "../db.js";

export interface Fix {
  kind: "remove-word" | "trim-title" | "fill-detail" | "remove-links" | "raise-price" | "reconnect" | "wait" | "relist" | "edit";
  label: string;
  /** One-tap change to the item, when FlipDesk can make it. */
  apply?: { field: "title" | "description" | "price" | "specifics"; value: unknown };
  href?: string;
}

const QUOTED = /["'“‘«]([^"'”’»]{2,40})["'”’»]/;
const BANNED = /(prohibit|not allowed|isn'?t allowed|doesn'?t allow|banned|restricted|not permitted|blocked|vero|keyword spam)/i;

/** Trim a title to 80 characters at a word boundary. */
export function trimTitle(t: string, max = 80) {
  if (t.length <= max) return t;
  const cut = t.slice(0, max + 1);
  const i = cut.lastIndexOf(" ");
  return (i > 40 ? cut.slice(0, i) : t.slice(0, max)).trim();
}

const removeWord = (title: string, word: string) =>
  title
    .replace(new RegExp(`\\b${word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "gi"), "")
    .replace(/\s{2,}/g, " ")
    .replace(/^[\s,/-]+|[\s,/-]+$/g, "")
    .trim();

export function fixFor(error: string, item: Item, marketplace: string): Fix | null {
  const e = error ?? "";
  const site = marketplace;
  // Sign-in expired: nothing on the item will fix it.
  if (/(invalid_grant|token (has )?expired|unauthori[sz]ed|\b401\b|reconnect|re-?authori[sz]e|not connected)/i.test(e))
    return { kind: "reconnect", label: `Reconnect ${site} (its sign-in expired), then retry`, href: "/connections" };
  // Site busy: retrying is the fix.
  if (/(rate limit|too many requests|\b429\b|timed? ?out|\b50[234]\b|temporarily|try again later|service unavailable)/i.test(e))
    return { kind: "wait", label: `${site} was busy. Retry usually works` };
  // Banned word in the title.
  if (BANNED.test(e) && /(word|term|keyword|title|brand)/i.test(e)) {
    const word = e.match(QUOTED)?.[1]?.trim();
    if (word && item.title.toLowerCase().includes(word.toLowerCase())) {
      const t = removeWord(item.title, word);
      return { kind: "remove-word", label: `Remove “${word}” from the title`, apply: { field: "title", value: t } };
    }
    return { kind: "edit", label: `${site} doesn't allow a word in the title. Edit the title (look for brand names you can't use, “replica”, “like”, ALL CAPS)`, href: `/items/${item.id}` };
  }
  // Title too long.
  if ((/title/i.test(e) && /(too long|80 char|exceed|maximum length|max(imum)? (of )?\d+)/i.test(e)) || item.title.length > 80)
    return { kind: "trim-title", label: `Shorten the title to 80 characters`, apply: { field: "title", value: trimTitle(item.title) } };
  // Links in the description.
  if (/(link|url|http|website|contact info)/i.test(e) && BANNED.test(e) && /https?:\/\/|www\./i.test(item.description ?? ""))
    return { kind: "remove-links", label: "Take the links out of the description", apply: { field: "description", value: (item.description ?? "").replace(/(https?:\/\/|www\.)\S+/gi, "").replace(/[ \t]{2,}/g, " ").trim() } };
  // Missing item specific (eBay calls them aspects).
  const missing = e.match(/(?:item specific|aspect)s?\s*["'“]?([A-Za-z][A-Za-z /&-]{1,30}?)["'”]?\s+(?:is |are )?(?:missing|required)/i) ?? e.match(/missing (?:required )?(?:item specifics?|aspects?):?\s*["'“]?([A-Za-z][A-Za-z /&-]{1,30})["'”]?/i);
  if (missing) {
    const name = missing[1].trim();
    const known: Record<string, string | null | undefined> = { brand: item.brand, size: item.size, color: item.color, colour: item.color };
    const have = known[name.toLowerCase()];
    if (have && !item.specifics?.[name]) return { kind: "fill-detail", label: `Add ${name}: ${have} to the item details`, apply: { field: "specifics", value: { ...(item.specifics ?? {}), [name]: have } } };
    return { kind: "fill-detail", label: `Fill in “${name}” on the item, then retry`, href: `/items/${item.id}` };
  }
  // Price below what the site accepts.
  const minPrice = e.match(/price[^$\d]{0,40}(?:at least|minimum(?: of)?|below)\s*\$?\s*(\d+(?:\.\d{1,2})?)/i);
  if (minPrice && Number(minPrice[1]) > item.price) return { kind: "raise-price", label: `Raise the price to $${Number(minPrice[1]).toFixed(2)} (the lowest ${site} accepts)`, apply: { field: "price", value: Number(minPrice[1]) } };
  // Listing gone on the site.
  if (/(listing (has )?ended|not found|\b404\b|no longer (available|exists)|does not exist)/i.test(e))
    return { kind: "relist", label: `The listing isn't live on ${site} anymore. Relist it from the item page`, href: `/items/${item.id}` };
  return null;
}
