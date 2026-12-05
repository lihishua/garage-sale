"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { supabaseBrowser, photoUrl } from "@/lib/supabase-browser";
import { STR, TAG_LABEL, money, priceOf, type Lang } from "@/lib/i18n";
import { showSize } from "@/lib/size";
import { TAGS, availableUnits, collageTiles, costOf, isLot, isPile, isWhole, type Item, type Sale, type Unit } from "@/lib/types";
import { DEFAULT_DIAL, fullPhone, validLocal, waDigits } from "@/lib/countries";
import { Heart, Chip, Sheet, Field, PhoneField, Toast, PrivacyNote, XButton, ZoomButton, Lightbox, Chevron, useConfirm } from "@/components/ui";

/**
 * The list holds **unit ids**, not item ids — a unit is the thing a buyer can
 * actually claim. The key is unchanged, so a list saved before this became
 * true survives as ids that match nothing at all: it reads as empty, which is
 * the harmless outcome and needs no migration.
 */
/** the למסירה chip. Prefixed so no tag a seller invents can ever collide. */
const FREE = "__free";

const wishKey = (slug: string) => `gs.wish.${slug}`;

/**
 * The request this browser last sent, so it can be taken back.
 *
 * Buyers never sign in, so there is no account to check a withdrawal against.
 * The id is the credential: a uuid that is never displayed, and `requests` is
 * readable only by its seller, so the only way to hold one is to have been the
 * browser that sent the list. That also sets the limit honestly — from another
 * phone, or after clearing the browser, she has to ask the seller instead.
 */
const reqKey = (slug: string) => `gs.req.${slug}`;

/**
 * Units this browser asked to hear about, so the sheet says "we'll email you"
 * instead of offering the same button twice. The address itself is kept too,
 * under its own key, so the next held item needs no retyping.
 */
const waitKey = (slug: string) => `gs.wait.${slug}`;

/**
 * Units on the list "in part": a pile shot in one photo, of which she wants
 * some. The unit is on the wish list either way; this only says how.
 */
const partKey = (slug: string) => `gs.part.${slug}`;
const EMAIL_KEY = "gs.email";

/** one photo of one unit — what the gallery in the item sheet walks */
type Slide = { unit: Unit; path: string; thumb: string };

/**
 * Every slide a card has: each unit's own photo, then that unit's extra views
 * in position order. One rule, no branching, and it covers every case the
 * seller can build — a crib shot from five angles is one unit, so five slides
 * that all carry the same single heart; twenty books are twenty units, so
 * twenty slides with twenty separate hearts.
 */
const slidesOf = (i: Item): Slide[] =>
  i.units.flatMap((u) => [
    { unit: u, path: u.photo_path, thumb: u.thumb_path },
    ...(u.photos ?? []).map((p) => ({ unit: u, path: p.photo_path, thumb: p.thumb_path })),
  ]);


export default function SaleClient({ sale, items: initial }: { sale: Sale; items: Item[] }) {
  const [lang] = useState<Lang>("he");
  const t = STR[lang];
  const { confirm: ask, dialog: confirmDialog } = useConfirm(lang);

  const [items, setItems] = useState(initial);
  const [wish, setWish] = useState<string[]>([]);
  // the chips she has on: any number of them, and none at all is הכל
  const [filters, setFilters] = useState<string[]>([]);
  const toggleFilter = (x: string) =>
    setFilters((fs) => (fs.includes(x) ? fs.filter((y) => y !== x) : [...fs, x]));
  // off by default: the whole sale — sold things included — shows on arrival
  const [onlyFree, setOnlyFree] = useState(false);
  const [sort, setSort] = useState("new");
  // the open card is held by id, not by value, so the sheet keeps up with a
  // status that changed under it after a send
  const [openId, setOpenId] = useState<string | null>(null);
  /** the photo being looked at full size, or none */
  const [zoom, setZoom] = useState<string | null>(null);
  const [slide, setSlide] = useState(0);
  const [panel, setPanel] = useState<null | "wish" | "checkout" | "sent">(null);
  const [buyer, setBuyer] = useState({ name: "", phone: "" });
  // the buyer's number goes to the seller as a wa.me link, so it needs its
  // country code as much as the seller's does — see lib/countries.ts
  const [dial, setDial] = useState(DEFAULT_DIAL);
  const [err, setErr] = useState<{ name?: string; phone?: string }>({});
  const [busy, setBusy] = useState(false);
  const [showTop, setShowTop] = useState(false);
  // the bottom of the page, about opening a sale of one's own: while it is on
  // screen the floating list button steps aside, or it sits right over the
  // "start mine" button. The list stays a tap away in the top corner.
  const footerRef = useRef<HTMLElement>(null);
  const [atFooter, setAtFooter] = useState(false);
  useEffect(() => {
    const el = footerRef.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver(([e]) => setAtFooter(e.isIntersecting));
    io.observe(el);
    return () => io.disconnect();
  }, []);
  const [toast, setToast] = useState<string | null>(null);
  const [sent, setSent] = useState<{ msg: string; phone: string | null; dropped: number } | null>(null);
  // units a reserve_units reply took back from this buyer without saying why —
  // see `standing` below
  const [claimed, setClaimed] = useState<Set<string>>(new Set());
  // the id of a request sent from this browser and not yet taken back
  const [pending, setPending] = useState<string | null>(null);
  // "tell me if it's back": which unit's email box is open, and what's in it
  const [waitFor, setWaitFor] = useState<string | null>(null);
  const [waitEmail, setWaitEmail] = useState("");
  const [waitErr, setWaitErr] = useState<string | undefined>();
  const [waited, setWaited] = useState<Set<string>>(new Set());
  const [parts, setParts] = useState<string[]>([]);

  /* the wish list lives in the browser — no account needed to keep one */
  useEffect(() => {
    try {
      const raw = localStorage.getItem(wishKey(sale.slug));
      if (raw) setWish(JSON.parse(raw));
    } catch { /* private mode, or corrupted — start empty */ }
  }, [sale.slug]);

  useEffect(() => {
    try { localStorage.setItem(wishKey(sale.slug), JSON.stringify(wish)); } catch { /* ignore */ }
  }, [wish, sale.slug]);

  useEffect(() => {
    try { setPending(localStorage.getItem(reqKey(sale.slug))); } catch { /* ignore */ }
  }, [sale.slug]);

  useEffect(() => {
    try { setParts(JSON.parse(localStorage.getItem(partKey(sale.slug)) ?? "[]")); } catch { /* start empty */ }
  }, [sale.slug]);
  const keepParts = (next: string[]) => {
    setParts(next);
    try { localStorage.setItem(partKey(sale.slug), JSON.stringify(next)); } catch { /* ignore */ }
  };

  useEffect(() => {
    try {
      setWaited(new Set(JSON.parse(localStorage.getItem(waitKey(sale.slug)) ?? "[]")));
      setWaitEmail(localStorage.getItem(EMAIL_KEY) ?? "");
    } catch { /* private mode, or corrupted — start empty */ }
  }, [sale.slug]);

  /** remembering, and forgetting, the request this browser is holding */
  const holdRequest = (id: string | null) => {
    setPending(id);
    try {
      if (id) localStorage.setItem(reqKey(sale.slug), id);
      else localStorage.removeItem(reqKey(sale.slug));
    } catch { /* private mode — the button simply will not survive a reload */ }
  };

  useEffect(() => {
    const onScroll = () => setShowTop(window.scrollY > 500);
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  const say = (m: string) => { setToast(m); setTimeout(() => setToast(null), 2600); };

  /** what a chip is called. A tag she invented has no entry in TAG_LABEL and
      is simply its own name. */
  const tagLabel = (x: string) => (x === FREE ? t.free : TAG_LABEL[x]?.[lang] ?? x);

  const wishSet = useMemo(() => new Set(wish), [wish]);

  /**
   * Keeping up with the sale while it is open: every 30 seconds, and at once
   * when the buyer comes back to the tab (from WhatsApp, say), the items are
   * fetched again, so what someone else has since held or sold greys out
   * without a refresh. Nothing depends on it for correctness — sending
   * re-checks every unit on the server — it only spares picking something
   * that is already gone. Paused while the tab is hidden.
   */
  const wishRef = React.useRef(wish);
  wishRef.current = wish;
  const itemsRef = React.useRef(items);
  itemsRef.current = items;
  useEffect(() => {
    const supabase = supabaseBrowser();
    let busy = false;
    const pull = async () => {
      if (busy || document.visibilityState !== "visible") return;
      busy = true;
      try {
        const { data, error } = await supabase
          .from("items")
          .select(
            "id, seller_id, title, description, price, price_for, is_lot, bundle_price, tags, measurements, created_at," +
            " units:item_units(id, item_id, photo_path, thumb_path, position, status," +
            " photos:unit_photos(id, unit_id, photo_path, thumb_path, position))"
          )
          .eq("seller_id", sale.id)
          .order("created_at", { ascending: false });
        if (error || !data) return;
        // the same ordering the server page applies
        const fresh: Item[] = (data as unknown as Item[])
          .map((r) => ({
            ...r,
            units: [...r.units]
              .sort((a, b) => a.position - b.position)
              .map((u) => ({ ...u, photos: [...(u.photos ?? [])].sort((a, b) => a.position - b.position) })),
          }))
          .filter((i) => i.units.length > 0);
        // a unit on her list that was free and no longer is: say so once
        const wasFree = new Set(itemsRef.current.flatMap((i) => i.units)
          .filter((u) => u.status === "available").map((u) => u.id));
        const lost = fresh.flatMap((i) => i.units).some((u) =>
          wishRef.current.includes(u.id) && wasFree.has(u.id) && u.status !== "available");
        setItems(fresh);
        if (lost) say(t.wishTaken);
      } finally {
        busy = false;
      }
    };
    const timer = setInterval(pull, 30_000);
    const onShow = () => { if (document.visibilityState === "visible") pull(); };
    document.addEventListener("visibilitychange", onShow);
    return () => { clearInterval(timer); document.removeEventListener("visibilitychange", onShow); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sale.id]);

  /**
   * What this page can honestly say about one unit right now.
   *
   * `sold` and `held` are the server's own words. `gone` is not: it is a unit
   * `reserve_units` handed back as unavailable, which says it is no longer
   * claimable and deliberately does not say whether it was sold or held. The
   * page repeats exactly that much — greyed, not hearteable, worded so it
   * asserts neither — rather than inventing a status nobody reported. The next
   * load carries the real one.
   */
  const standing = (u: Unit) =>
    u.status === "sold" ? "sold" as const
      : u.status === "reserved" ? "held" as const
        : claimed.has(u.id) ? "gone" as const : "free" as const;

  /**
   * A lot priced "for the whole pile" is one thing to buy, whatever its photo
   * count. Its heart takes every free unit at once, the units inside have no
   * hearts of their own, and it costs its price once — not once per photo.
   */
  const whole = isWhole;

  /**
   * What a list line costs, in words where there is no number: a pile priced
   * per item is "₪10 ליחידה", the count being the WhatsApp conversation's.
   */
  const costText = (i: Item, n: number) => {
    const c = costOf(i, n);
    return c === null ? `${priceOf(i.price, lang)} ${t.perUnit}` : priceOf(c, lang);
  };

  /** what is still there to claim: available per the server, and not taken since */
  const freeUnits = (i: Item) => availableUnits(i).filter((u) => !claimed.has(u.id));

  // Every count is over *free units* — the things still there to claim.
  // A category whose units have all gone loses its chip rather than offering a
  // number that leads to nothing claimable; its cards are still in "הכל".
  /**
   * Which chips exist at all. Built from the sale's own items rather than from
   * TAGS, because a seller can invent a tag — built-ins first, in their
   * settled order, then hers in the order they turn up.
   */
  const saleTags = useMemo(() => {
    const seen = new Set<string>();
    items.forEach((i) => i.tags.forEach((x) => seen.add(x)));
    return [...TAGS.filter((x) => seen.has(x)), ...[...seen].filter((x) => !TAGS.includes(x as never))];
  }, [items]);

  /**
   * The chips count everything they show — held and sold things included,
   * since the grid shows those too, greyed. Counting only the free ones made
   * "all" read the same as the "only available" switch beside it, which is
   * where the free count belongs.
   */
  const counts = useMemo(() => {
    const c: Record<string, number> = { all: 0 };
    items.forEach((i) => {
      const n = i.units.length;
      c.all += n;
      if (i.price === 0) c[FREE] = (c[FREE] ?? 0) + n;
      i.tags.forEach((tag) => { c[tag] = (c[tag] ?? 0) + n; });
    });
    return c;
  }, [items]);

  // A send can empty a category the buyer is standing in. Its chip goes with
  // it, and a filter whose chip is gone narrows the grid with nothing pressed
  // to undo it — so drop it.
  useEffect(() => {
    if (filters.some((x) => !(counts[x] > 0))) setFilters((fs) => fs.filter((x) => counts[x] > 0));
  }, [counts, filters]);

  /** in any of the chips that are on — books and furniture is both piles */
  const inFilters = (i: Item) =>
    filters.length === 0 || filters.some((x) => (x === FREE ? i.price === 0 : i.tags.includes(x)));

  // what the chips that are on hold between them, counted once each: a
  // listing tagged both books and kids is not two
  const pickedCount = useMemo(
    () => items.filter(inFilters).reduce((n, i) => n + freeUnits(i).length, 0),
    [items, filters, claimed]
  );

  const shown = useMemo(() => {
    const list = items.filter((i) =>
      inFilters(i) &&
      (!onlyFree || availableUnits(i).some((u) => !claimed.has(u.id))));
    if (sort === "low") return [...list].sort((a, b) => a.price - b.price);
    if (sort === "high") return [...list].sort((a, b) => b.price - a.price);
    return list;
  }, [items, filters, onlyFree, sort, claimed]);

  // The list, resolved against what is still claimable: stale ids from an old
  // visit and units someone else took both drop out on their own.
  const wishUnits = useMemo(
    () => items.flatMap((i) => i.units
      .filter((u) => wishSet.has(u.id) && u.status === "available" && !claimed.has(u.id))
      .map((u) => ({ unit: u, item: i }))),
    [items, wishSet, claimed]
  );

  // grouped by card, because that is how both the list panel and the seller's
  // WhatsApp message read it: "מארז ספרים ×3 — ₪30"
  const wishGroups = useMemo(() => {
    const m = new Map<string, { item: Item; units: Unit[] }>();
    wishUnits.forEach(({ unit, item }) => {
      const g = m.get(item.id) ?? { item, units: [] };
      g.units.push(unit);
      m.set(item.id, g);
    });
    return [...m.values()];
  }, [wishUnits]);

  // `price` is per unit, so the total counts photos, not cards. The bundle
  // price deliberately does not enter here: it is the seller's offer to make
  // in the chat, and reserve_units has no notion of it.
  const wishTotal = wishGroups.reduce((s, g) => s + (costOf(g.item, g.units.length) ?? 0), 0);
  // a pile priced per item has no sum yet; with nothing else, no total either
  const wishPriced = wishGroups.some((g) => costOf(g.item, g.units.length) !== null);

  const open = openId ? items.find((i) => i.id === openId) ?? null : null;
  const slides = useMemo(() => (open ? slidesOf(open) : []), [open]);
  // a unit that just went to someone else can shrink the gallery under us
  const at = Math.min(slide, Math.max(slides.length - 1, 0));
  const cur = slides[at] ?? null;

  /**
   * The photo the grid shows for a card: the first one still up for grabs.
   * Falling back to `units[0]` only once nothing is free, where the card is
   * greyed and banded and so reads honestly anyway. Showing a claimed photo on
   * a live card would offer a buyer one book and hand them another.
   */
  const coverOf = (i: Item) => freeUnits(i)[0] ?? i.units[0];

  // opens on the photo the card was showing, not blindly on the first slide,
  // for the same reason
  const openCard = (i: Item) => {
    const cover = coverOf(i);
    setOpenId(i.id);
    setSlide(Math.max(slidesOf(i).findIndex((s) => s.unit.id === cover.id), 0));
  };

  /* ---- the two levels of hearting, both writing the same list ---- */

  // inside the sheet: this photo's unit alone
  const toggleUnit = (u: Unit) => {
    if (standing(u) !== "free") return;
    // a per-pile lot is taken whole or not at all; its photos are not the unit
    const owner = items.find((i) => i.units.some((x) => x.id === u.id));
    if (owner && whole(owner)) { toggleCard(owner); return; }
    setWish((w) => (w.includes(u.id) ? w.filter((x) => x !== u.id) : [...w, u.id]));
  };

  // on the card: pressed means every free unit of it is already on the list —
  // which is exactly what the gesture from outside means, "I want the whole
  // מארז". Un-hearting one photo inside then leaves the card unpressed with
  // the rest still on the list, and that is honest.
  const cardOn = (i: Item) => {
    const free = freeUnits(i);
    return free.length > 0 && free.every((u) => wishSet.has(u.id));
  };

  const toggleCard = (i: Item) => {
    const free = freeUnits(i).map((u) => u.id);
    if (!free.length) return;
    const on = cardOn(i);
    setWish((w) => (on
      ? w.filter((x) => !free.includes(x))
      : [...w, ...free.filter((x) => !w.includes(x))]));
    // from the card, a pile is wanted whole
    if (!on && parts.some((x) => free.includes(x))) keepParts(parts.filter((x) => !free.includes(x)));
  };

  /* ---- the decision at the bottom of the item sheet ----
     Every one of these closes the card. The buyer came in to make up her
     mind; once she has, there is nothing else in there to do. The × in the
     sheet's own header is the way out without deciding. */

  // a single item or set: one unit, one button, either direction
  const decideOne = (u: Unit) => { toggleUnit(u); setOpenId(null); };

  // a מארז, "אני רוצה הכל": every unit of it still up for grabs. Adds rather
  // than replaces, so units already hearted inside stay exactly once.
  const decideAll = (i: Item) => {
    const free = freeUnits(i).map((u) => u.id);
    setWish((w) => [...w, ...free.filter((x) => !w.includes(x))]);
    setOpenId(null);
  };

  /**
   * A מארז, "אני רוצה רק את מה שסימנתי". The hearts on the photos have already
   * written every marked unit to the list, so there is nothing left to add —
   * what she is saying with this button is "that is the lot, I am done", and
   * closing is the whole of it. It has a name of its own so it reads as the
   * decision it is rather than as a stray close, and it is held shut while
   * nothing is marked: "only what I marked" is not a sentence about nothing.
   */
  const decideMarked = () => setOpenId(null);

  /** a pile shot once, priced per item: all of it, or some of it */
  const decidePile = (u: Unit, part: boolean) => {
    setWish((w) => (w.includes(u.id) ? w : [...w, u.id]));
    keepParts(part ? [...parts.filter((x) => x !== u.id), u.id] : parts.filter((x) => x !== u.id));
    setOpenId(null);
  };

  /** how many of a card's free units carry a heart right now */
  const markedIn = (i: Item) => freeUnits(i).filter((u) => wishSet.has(u.id)).length;

  // the × in the list panel drops the whole grouped row it sits on
  const dropCard = (i: Item) => {
    const ids = new Set(i.units.map((u) => u.id));
    setWish((w) => w.filter((x) => !ids.has(x)));
  };

  async function send() {
    const e: typeof err = {};
    if (!buyer.name.trim()) e.name = t.errName;
    if (!validLocal(buyer.phone)) e.phone = t.errPhone;
    if (Object.keys(e).length) { setErr(e); return; }
    setErr({});
    setBusy(true);

    const ids = wishUnits.map(({ unit }) => unit.id);
    const phone = fullPhone(dial, buyer.phone);
    const supabase = supabaseBrowser();
    const { data, error } = await supabase.rpc("reserve_units", {
      p_slug: sale.slug, p_unit_ids: ids, p_name: buyer.name.trim(), p_phone: phone,
      p_part: ids.filter((x) => parts.includes(x)),
    });
    setBusy(false);

    if (error || !data?.ok) { say(t.errSend); return; }

    const reserved: string[] = data.reserved ?? [];
    const unavailable: string[] = data.unavailable ?? [];

    // Two different things, kept apart. A `reserved` unit is now genuinely held
    // for this buyer, and the server said so — that is a status, so it goes on
    // the unit. An `unavailable` one went to someone else and the reply does
    // not say whether it was held or sold, so it goes into `claimed` instead
    // and the page says only what it knows: no longer yours. Writing
    // "reserved" onto it would have put "מישהו ביקש" under a photo that was
    // actually sold.
    setItems((prev) => prev.map((i) => ({
      ...i,
      units: i.units.map((u) => (reserved.includes(u.id) ? { ...u, status: "reserved" as const } : u)),
    })));
    setClaimed((prev) => new Set([...prev, ...unavailable]));
    setWish([]);
    keepParts([]);
    // null when nothing was held, in which case no request row exists either
    holdRequest(data.request ?? null);

    // Nothing held means nothing to send, and no number to send it to:
    // `seller_phone` comes back null unless something was actually reserved,
    // deliberately, so the (public) slug alone cannot be used to harvest it.
    if (reserved.length === 0) { setPanel(null); say(t.allTaken); return; }

    // one line per card, however many of its photos are on the list
    const held = new Map<string, { item: Item; n: number }>();
    items.forEach((i) => i.units.forEach((u) => {
      if (!reserved.includes(u.id)) return;
      const g = held.get(i.id) ?? { item: i, n: 0 };
      g.n += 1;
      held.set(i.id, g);
    }));
    // a pile says which: all of it or some, with its per-item price
    const pileNote = (item: Item) =>
      !isPile(item) || whole(item) ? ""
        : ` (${item.units.some((u) => parts.includes(u.id)) ? t.partOfLot : t.wholeLot})`;
    const lines = [...held.values()]
      .map(({ item, n }) => `• ${item.title}${pileNote(item)}${n > 1 && !whole(item) ? ` ×${n}` : ""} — ${item.price > 0 ? costText(item, n) : t.freeToggle}`)
      .join("\n");
    const msg = `${t.buyerMsgHead(data.seller_name)}\n\n${lines}\n\n${buyer.name.trim()}`;

    setSent({ msg, phone: data.seller_phone ?? null, dropped: unavailable.length });
    setPanel("sent");
  }

  /**
   * Taking the whole request back. The units return to the sale and — the part
   * that matters to a buyer who is rethinking rather than leaving — everything
   * she asked for lands back on her own list, ready to send again or to edit
   * down. `release_request` frees only units it still holds, so anything the
   * seller has since marked sold stays sold and simply does not come back.
   */
  async function withdraw() {
    if (!pending || busy) return;
    if (!(await ask(t.withdrawConfirm))) return;
    setBusy(true);
    const supabase = supabaseBrowser();
    const { data, error } = await supabase.rpc("release_request", { p_request_id: pending });
    setBusy(false);

    if (error) { say(t.withdrawErr); return; }
    // the row is gone: withdrawn twice, or the seller got there first. Stop
    // offering a button for something that no longer exists.
    if (!data?.ok) { holdRequest(null); say(t.withdrawGone); return; }

    const released: string[] = data.released ?? [];
    setItems((prev) => prev.map((i) => ({
      ...i,
      units: i.units.map((u) => (released.includes(u.id) ? { ...u, status: "available" as const } : u)),
    })));
    setClaimed((prev) => {
      const next = new Set(prev);
      released.forEach((id) => next.delete(id));
      return next;
    });
    setWish((w) => [...w, ...released.filter((x) => !w.includes(x))]);
    holdRequest(null);
    say(t.withdrawn);
  }

  /**
   * Asking to be told when a held unit is back. The server re-checks the
   * status: a unit freed while the sheet sat open comes back as "available",
   * and the page catches up rather than taking an email for nothing.
   */
  async function joinWait(u: Unit) {
    const email = waitEmail.trim();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { setWaitErr(t.waitBadEmail); return; }
    setWaitErr(undefined);
    setBusy(true);
    const { data, error } = await supabaseBrowser().rpc("wait_for_unit", { p_unit_id: u.id, p_email: email });
    setBusy(false);
    if (error || !data) { say(t.waitErr); return; }
    if (!data.ok) {
      if (data.error === "bad_email") { setWaitErr(t.waitBadEmail); return; }
      if (data.error === "available" || data.error === "sold") {
        const status = data.error as "available" | "sold";
        setItems((prev) => prev.map((i) => ({
          ...i, units: i.units.map((x) => (x.id === u.id ? { ...x, status } : x)),
        })));
        say(status === "available" ? t.waitBack : t.soldNote);
        return;
      }
      say(t.waitErr);
      return;
    }
    const next = new Set(waited).add(u.id);
    setWaited(next);
    setWaitFor(null);
    try {
      localStorage.setItem(waitKey(sale.slug), JSON.stringify([...next]));
      localStorage.setItem(EMAIL_KEY, email);
    } catch { /* private mode — the note won't survive a reload */ }
  }

  const openWa = (phone: string, text: string) =>
    window.open(`https://wa.me/${waDigits(phone)}?text=${encodeURIComponent(text)}`, "_blank");


  /** what a claimed unit says on its band — the server's word where there is one */
  const unitBand = (u: Unit) =>
    standing(u) === "sold" ? t.soldBand : standing(u) === "held" ? t.taken : t.claimedBand;

  /**
   * The band on a card with nothing left. נמכר only when every unit really
   * sold, מישהו ביקש only when every one is held; a card that mixes the two —
   * or holds a unit we only know is gone — gets נתפס, which is true of all of
   * them and claims none.
   */
  const bandFor = (i: Item) => {
    const how = i.units.map(standing);
    if (how.every((s) => s === "sold")) return i.units.length > 1 ? t.allSold : t.soldBand;
    if (how.every((s) => s === "held")) return t.taken;
    return i.units.length > 1 ? t.allGone : t.claimedBand;
  };

  return (
    <>
      <button className="gs-fab" onClick={() => setPanel("wish")}
        aria-label={t.wishList + (wishUnits.length ? ` (${wishUnits.length})` : "")}>
        <Heart on={wishUnits.length > 0} />
        {wishUnits.length > 0 && <span className="gs-fab-count">{wishUnits.length}</span>}
      </button>

      <main className="gs-wrap">
        <header className="gs-head">
          <img className="gs-logo" src="/logo.webp" alt="Garage Sale" />
          {/* what this page is, for someone who just tapped a link */}
          <div className="gs-welcome">
            <p className="gs-welcome-h">{t.welcome(sale.sale_name || sale.display_name)}</p>
            <p>{t.welcomeA} <span className="gs-welcome-heart"><Heart on /></span> {t.welcomeB}</p>
            <p>{t.welcomeC}</p>
          </div>
        </header>

        {items.length === 0 ? (
          <p className="gs-empty">{t.saleEmpty}</p>
        ) : (
          <>
            <div className="gs-filters" role="group">
              <Chip on={filters.length === 0} onClick={() => setFilters([])}>
                {t.all} <span className="gs-chip-n">{counts.all}</span>
              </Chip>
              {counts[FREE] > 0 && (
                <Chip on={filters.includes(FREE)} onClick={() => toggleFilter(FREE)}>
                  {t.free} <span className="gs-chip-n">{counts[FREE]}</span>
                </Chip>
              )}
              {saleTags.filter((tag) => counts[tag] > 0).map((tag) => (
                <Chip key={tag} on={filters.includes(tag)} onClick={() => toggleFilter(tag)}>
                  {tagLabel(tag)} <span className="gs-chip-n">{counts[tag]}</span>
                </Chip>
              ))}
            </div>
            {/* one line of settings under the chips: the "only available"
                switch at the start, the sort at the end. The switch filters
                the same grid as the chips, but it is a setting, not one of
                the choices, so it is not among them */}
            <div className="gs-sortbar">
              <label className="gs-switch">
                <input type="checkbox" checked={onlyFree} onChange={(e) => setOnlyFree(e.target.checked)} />
                <span className="gs-switch-knob" aria-hidden="true" />
                {/* how many are free in what the chips show: always there, so
                    pressing a chip changes a number rather than moving the page */}
                <span>{t.onlyAvailable} <span className="gs-chip-n">{pickedCount}</span></span>
              </label>
              <label className="gs-sort">
                <span>{t.sort}</span>
                <select value={sort} onChange={(e) => setSort(e.target.value)}>
                  <option value="new">{t.sortNew}</option>
                  <option value="low">{t.sortLow}</option>
                  <option value="high">{t.sortHigh}</option>
                </select>
              </label>
            </div>

            {shown.length === 0 ? (
              <p className="gs-empty">
                {filters.length === 0 ? t.nothingFree : t.emptyFilter(filters.map(tagLabel).join(", "))}
              </p>
            ) : (
              <div className="gs-grid">
                {shown.map((it) => {
                  const cover = coverOf(it);
                  const free = freeUnits(it).length;
                  const many = it.units.length > 1;
                  // greys only when every one of its units is gone: 17 of 20
                  // left is a live card, with the three greyed inside it
                  const gone = free === 0;
                  const on = cardOn(it);
                  return (
                    <article key={it.id} className={"gs-card" + (gone ? " taken" : "")}>
                      <button className="gs-photo" onClick={() => openCard(it)} aria-label={it.title}>
                        {/* A מארז shows a collage of its units, in their own
                            order — deliberately not "the ones still free".
                            Which photos land in the grid says nothing about
                            availability; the count below and the greying of
                            the whole card carry that, and only they. */}
                        {many ? (
                          <div className={`gs-collage gs-collage-${collageTiles(it.units.length)}`}>
                            {it.units.slice(0, collageTiles(it.units.length)).map((u) => (
                              <img key={u.id} src={photoUrl(u.thumb_path)} alt="" loading="lazy" />
                            ))}
                          </div>
                        ) : (
                          <img src={photoUrl(cover.thumb_path)} alt={it.title} loading="lazy" />
                        )}
                        {gone && <span className={"gs-band" + (bandFor(it) === t.taken ? " held" : "")}>{bandFor(it)}</span>}
                      </button>
                      {/* the label follows the press, so nothing announces
                          "add" on a control that is about to remove */}
                      <button className="gs-heart" onClick={() => toggleCard(it)}
                        disabled={gone} aria-pressed={on}
                        aria-label={on
                          ? (isLot(it) ? t.dropAll : t.onList)
                          : (isLot(it) ? t.wantAll : t.addToList)}>
                        <Heart on={on} />
                      </button>
                      <div className="gs-card-body">
                        <h3 className="gs-card-title">{it.title}</h3>
                        <div className="gs-card-row">
                          <span className="gs-price">
                            {priceOf(it.price, lang)}
                            {/* a single crib has nothing to be "per unit" of */}
                            {isLot(it) && <span className="gs-detail-per"> {whole(it) ? t.forAll : t.perUnit}</span>}
                          </span>
                          {many && free > 0 && (
                            <span className="gs-tags">{t.unitsLeft(free)}</span>
                          )}
                        </div>
                        {/* furniture: the numbers a buyer measures her room
                            against, on the card, before she taps anything */}
                        {it.measurements && (
                          <p className="gs-card-size" dir={showSize(it.measurements).dir}>{showSize(it.measurements).text}</p>
                        )}
                        {/* on its own line rather than sharing one with the
                            count: a lot showed the count *instead of* its tags,
                            so a tagged lot never showed a tag at all */}
                        {it.tags.length > 0 && (
                          <p className="gs-card-tags">
                            {it.tags.map((x) => tagLabel(x)).join(" · ")}
                          </p>
                        )}
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </>
        )}

        {/* the sale ends here, said in words on a heavy line; what follows is
            about the app, not this sale, so it sits apart in a box of its own */}
        <div className="gs-sale-end" role="separator"><span>{t.saleEnd}</span></div>
        <footer className="gs-footer" ref={footerRef}>
          <p className="gs-footer-lead">{t.ownSaleLead}</p>
          <img className="gs-arrow" src="/arrow.webp" alt="" aria-hidden="true" />
          <Link href="/login?mode=signup"><button className="gs-btn gs-btn-mustard gs-btn-big">{t.startMine}</button></Link>
          <PrivacyNote lang={lang} />
        </footer>
      </main>

      {/* The bar rides along the bottom for the whole visit: the list is what
          the buyer came to build, and it should never be more than a glance
          away. It shows up once there is something to show — a list, or a
          request still open — so an untouched sale is not fronted by a bar
          about nothing. */}
      {/* floating a fifth of the way up, like the seller's make-an-item
          button: at the bottom edge a bar is easy to miss */}
      {(wishUnits.length > 0 || pending) && !atFooter && (
        <div className="gs-float">
          {pending && <p className="gs-float-note">{t.pendingNote}</p>}
          <div className="gs-float-row">
            {wishUnits.length > 0 && (
              <button className="gs-btn gs-btn-orange gs-float-btn" onClick={() => setPanel("wish")}>
                {t.myList} ({wishUnits.length})
              </button>
            )}
            {pending && (
              <button className="gs-btn gs-btn-cream gs-float-btn" onClick={withdraw} disabled={busy}>
                {t.withdraw}
              </button>
            )}
          </div>
        </div>
      )}

      {showTop && (
        <button className="gs-top"
          aria-label={t.toTop}
          onClick={() => window.scrollTo({ top: 0, behavior: "smooth" })}>
          <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
            <path d="M12 19V6M6 12l6-6 6 6" fill="none" stroke="#FCFBF7" strokeWidth="1.8"
              strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
      )}

      {zoom && <Lightbox src={zoom} alt={open?.title ?? ""} onClose={() => setZoom(null)} closeLabel={t.zoomOut} />}

      {open && cur && (
        <Sheet title={open.title} hand look onClose={() => setOpenId(null)}
          sub={open.tags.length > 0 && open.tags.map((x) => tagLabel(x)).join(" · ")}>
          {/* Hearts belong to a מארז alone. There each photo is a separate
              thing to want, so each carries its own claim on its own unit.
              A single item or set is one decision however many angles it was
              shot from, and a heart per angle was the wrong instrument for
              it — so its gallery is just pictures, and the one decision is
              the one button at the bottom. */}
          {/* a held unit is shown in full colour: the buyer is deciding whether
              to wait for it, so they need to see it properly. Only what is
              gone for good greys out. */}
          <div className={"gs-slide" + (!["free", "held"].includes(standing(cur.unit)) ? " gone" : "")}>
            <div className="gs-detail-photo">
              <img src={photoUrl(cur.path)} alt={open.title} />
            </div>
            {/* the photo here is cropped to a short box; the glass shows the
                whole of it, full size */}
            <ZoomButton onClick={() => setZoom(photoUrl(cur.path))} label={t.zoomIn} />
            {/* several photos: a small arrow astride each side of the photo,
                the strip under it still there for jumping straight to one */}
            {slides.length > 1 && (
              <>
                <button type="button" className="gs-flip gs-flip-prev" aria-label={t.prevPhoto}
                  onClick={() => setSlide((at + slides.length - 1) % slides.length)}>
                  <Chevron />
                </button>
                <button type="button" className="gs-flip gs-flip-next" aria-label={t.nextPhoto}
                  onClick={() => setSlide((at + 1) % slides.length)}>
                  <Chevron />
                </button>
              </>
            )}
            {standing(cur.unit) !== "free" ? (
              <span className={"gs-band" + (standing(cur.unit) === "held" ? " held" : "")}>{unitBand(cur.unit)}</span>
            ) : open.units.length > 1 && !whole(open) && (
              <button className="gs-heart" onClick={() => toggleUnit(cur.unit)}
                aria-pressed={wishSet.has(cur.unit.id)}
                aria-label={wishSet.has(cur.unit.id) ? t.onList : t.addToList}>
                <Heart on={wishSet.has(cur.unit.id)} />
              </button>
            )}
          </div>

          {slides.length > 1 && (
            <div className="gs-pool gs-pool-sm">
              {slides.map((s, n) => (
                <button key={`${s.unit.id}-${s.path}`} type="button"
                  className={"gs-pick" + (n === at ? " cur" : "") + (!["free", "held"].includes(standing(s.unit)) ? " gone" : "")}
                  onClick={() => setSlide(n)} aria-pressed={n === at}
                  aria-label={t.photoOf(n + 1, slides.length)}>
                  <img src={photoUrl(s.thumb)} alt="" loading="lazy" />
                  {standing(s.unit) !== "free" && <span className="gs-pick-tag">{unitBand(s.unit)}</span>}
                </button>
              ))}
            </div>
          )}

          <p className="gs-detail-price">
            {priceOf(open.price, lang)}
            {isLot(open) && <span className="gs-detail-per"> {whole(open) ? t.forAll : t.perUnit}</span>}
          </p>
          {/* "נשארו 0" is not a thing anyone says — a מארז with nothing left
              says so instead, the same guard the card uses */}
          {open.units.length > 1 && (
            <p className="gs-detail-per">
              {freeUnits(open).length > 0 ? t.unitsLeft(freeUnits(open).length) : bandFor(open)}
            </p>
          )}
          <p className="gs-detail-desc">{open.description}</p>
          {open.measurements && (
            <p className="gs-detail-size"><b>{t.measurements}</b> · <span dir={showSize(open.measurements).dir}>{showSize(open.measurements).text}</span></p>
          )}
          {/* about the photo on screen, whichever kind of card this is */}
          {standing(cur.unit) !== "free" && (
            <p className="gs-note">
              {standing(cur.unit) === "sold" ? t.soldNote
                : standing(cur.unit) === "held" ? t.takenNote : t.goneNote}
            </p>
          )}
          {/* held may yet come back: leave an email and hear the moment it does */}
          {standing(cur.unit) === "held" && (
            waited.has(cur.unit.id) ? (
              <p className="gs-wait-done">{t.waitDone}</p>
            ) : waitFor === cur.unit.id ? (
              <div className="gs-wait">
                <Field label={t.waitEmail} value={waitEmail} err={waitErr} ltr type="email"
                  onChange={setWaitEmail} placeholder="name@example.com" />
                <button className="gs-btn gs-btn-orange gs-btn-wide" disabled={busy}
                  onClick={() => joinWait(cur.unit)}>
                  {busy ? t.loading : t.waitSend}
                </button>
              </div>
            ) : (
              <button className="gs-btn gs-btn-orange gs-btn-wide" onClick={() => setWaitFor(cur.unit.id)}>
                {t.waitAsk}
              </button>
            )
          )}

          {/* The decision. A מארז gets two, because "all of it" and "only
              these" are genuinely different things to want; anything else
              gets one, because there is only one thing here to want. Nothing
              at all when nothing is left to claim — the note above has
              already said why. */}
          {open.units.length > 1 && !whole(open) ? (
            freeUnits(open).length > 0 && (
              <div className="gs-lot-actions">
                <button className="gs-btn gs-btn-orange" onClick={() => decideAll(open)}>
                  {t.wantEverything}
                </button>
                <button className="gs-btn gs-btn-cream" onClick={decideMarked}
                  disabled={markedIn(open) === 0}>
                  {t.wantMarked}
                </button>
              </div>
            )
          ) : whole(open) ? (
            // a per-pile lot: one thing to want, in either direction, like a set
            freeUnits(open).length > 0 && (
              <button className={"gs-btn gs-btn-wide " + (cardOn(open) ? "gs-btn-cream" : "gs-btn-orange")}
                onClick={() => { toggleCard(open); setOpenId(null); }}>
                {cardOn(open) ? t.dropAll : t.wantAll}
              </button>
            )
          ) : isPile(open) && open.price > 0 ? (
            // a pile shot once, priced per item: all of it, or some — how many
            // is for the WhatsApp conversation. Held whole either way.
            standing(cur.unit) === "free" && (
              wishSet.has(cur.unit.id) ? (
                <button className="gs-btn gs-btn-wide gs-btn-cream" onClick={() => decideOne(cur.unit)}>
                  {t.dropThis} · {parts.includes(cur.unit.id) ? t.partOfLot : t.wholeLot}
                </button>
              ) : (
                <div className="gs-lot-actions">
                  <button className="gs-btn gs-btn-orange" onClick={() => decidePile(cur.unit, false)}>
                    {t.wantAll}
                  </button>
                  <button className="gs-btn gs-btn-cream" onClick={() => decidePile(cur.unit, true)}>
                    {t.wantPart}
                  </button>
                </div>
              )
            )
          ) : standing(cur.unit) === "free" && (
            <button className={"gs-btn gs-btn-wide " + (wishSet.has(cur.unit.id) ? "gs-btn-cream" : "gs-btn-orange")}
              onClick={() => decideOne(cur.unit)}>
              {wishSet.has(cur.unit.id) ? t.dropThis : t.addToList}
            </button>
          )}
        </Sheet>
      )}

      {panel === "wish" && (
        <Sheet title={t.wishList} onClose={() => setPanel(null)}>
          {wishGroups.length === 0 ? <p className="gs-empty">{t.wishEmpty}</p> : (
            <>
              <ul className="gs-list">
                {wishGroups.map((g) => (
                  <li key={g.item.id} className="gs-list-row">
                    <img className="gs-mini" src={photoUrl(g.units[0].thumb_path)} alt="" />
                    <span className="gs-list-name">
                      {g.item.title}{g.units.length > 1 && ` ×${g.units.length}`}
                      {isPile(g.item) && !whole(g.item) && g.item.price > 0 && (
                        <span className="gs-detail-per"> · {parts.includes(g.units[0].id) ? t.partOfLot : t.wholeLot}</span>
                      )}
                    </span>
                    <span className="gs-price">{costText(g.item, g.units.length)}</span>
                    <XButton onClick={() => dropCard(g.item)} label={t.close} />
                  </li>
                ))}
              </ul>
              {wishPriced && <p className="gs-total">{t.total} <b>{money(wishTotal)}</b></p>}
              <button className="gs-btn gs-btn-orange gs-btn-wide" onClick={() => setPanel("checkout")}>
                {t.sendList(sale.display_name)}
              </button>
            </>
          )}
        </Sheet>
      )}

      {panel === "checkout" && (
        // held shut while the reservation is in flight: sending twice would
        // hold the same units under two requests
        // narrow, and only the boxes: each says what goes in it
        <Sheet title={t.whoAsks} busy={busy} narrow onClose={() => setPanel("wish")}>
          <Field label={t.yourName} bare value={buyer.name} err={err.name}
            onChange={(v) => setBuyer({ ...buyer, name: v })} placeholder={t.yourName} />
          <PhoneField label={t.phone} bare dial={dial} onDial={setDial} lang={lang}
            value={buyer.phone} err={err.phone}
            onChange={(v) => setBuyer({ ...buyer, phone: v })} />
          <button className="gs-btn gs-btn-orange gs-btn-wide" onClick={send} disabled={busy}>
            {busy ? t.loading : t.send}
          </button>
        </Sheet>
      )}

      {panel === "sent" && sent && (
        <Sheet title={t.sentTitle(sale.display_name)} onClose={() => setPanel(null)}>
          {sent.dropped > 0 && <p className="gs-note">{t.someGone}</p>}
          {/* the list is already on the seller's board: WhatsApp is a nudge,
              not a step, and the buyer is told so before seeing the button */}
          <p className="gs-lead">{t.sentLead}</p>
          <div className="gs-wa">{sent.msg}</div>
          {sent.phone ? (
            <button className="gs-btn gs-btn-green gs-btn-wide" onClick={() => openWa(sent.phone!, sent.msg)}>
              {t.openWa(sale.display_name)}
            </button>
          ) : (
            // shouldn't happen — the number comes back whenever something was
            // reserved, and we only get here if something was — but the
            // message is theirs either way, so hand it over instead of
            // opening a chat with "null"
            <p className="gs-note">{t.noPhone}</p>
          )}
          <button className="gs-btn-ghost" onClick={() => setPanel(null)}>{t.backToSale}</button>
        </Sheet>
      )}

      {confirmDialog}
      {toast && <Toast text={toast} />}
    </>
  );
}
