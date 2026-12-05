"use client";

import React, { useRef, useState } from "react";
import { supabaseBrowser, photoUrl } from "@/lib/supabase-browser";
import { STR } from "@/lib/i18n";
import { isLot, type Item, type StagedPhoto, type Unit, type UnitPhoto } from "@/lib/types";
import { Sheet, TagPicker, SizeFields } from "@/components/ui";
import { formatSize, parseSize, sizeFilled, type Size } from "@/lib/size";

/**
 * Change what a listing says — and, while nobody has claimed any of it,
 * what kind of listing it is.
 *
 * Units carry `status` and are referenced by `request_items`, so this form
 * never adds or removes one itself. The one thing that does reshape them is
 * the kind switch, and that goes through `reshape_item`, which rebuilds the
 * units from the same photos in one transaction and refuses outright if any
 * unit is reserved or sold. Everything else here is the words and prices
 * around a fixed set of units: title, description, price, bundle price,
 * tags, measurements.
 *
 * A bundle price belongs only to a lot (see CreateItem) — a single crib
 * never gets one, whatever she types, because the field isn't even shown.
 *
 * Its photos can be changed here after the listing is made: added from the
 * gallery (to a single thing as another view of it, to a lot as one more
 * thing in it — the same rule CreateItem follows), taken out back to the
 * gallery, and, for a single thing, which one is the cover.
 */
export default function EditItem({ item, onClose, onSaved, onUnitsChanged, gallery, onGalleryTaken, onGalleryAdded, knownTags, onTagMade, onTagDropped }: {
  item: Item;
  onClose: () => void;
  onSaved: (item: Item) => void;
  /** a photo was added, removed or made the cover: the units as saved */
  onUnitsChanged: (units: Unit[]) => void;
  /** the waiting photos that may be added — none already in a listing */
  gallery: StagedPhoto[];
  /** these left the gallery for this listing */
  onGalleryTaken: (ids: string[]) => void;
  /** these came back to the gallery out of this listing */
  onGalleryAdded: (rows: StagedPhoto[]) => void;
  /** the built-in tags plus every one her board already uses */
  knownTags: string[];
  onTagMade: (tag: string) => void;
  onTagDropped: (tag: string) => void;
}) {
  const t = STR.he;
  const supabase = supabaseBrowser();

  /**
   * Every photo the listing owns, whichever shape it is in: a set is one unit
   * with the rest as its extra views, a lot is one unit per photo. The count
   * is what decides whether the kind question is even worth asking, and it is
   * what the question quotes.
   */
  const [units, setUnits] = useState(item.units);
  const photoCount = units.reduce((n, u) => n + 1 + (u.photos?.length ?? 0), 0);
  // what it is now, and what she wants it to be. `many` drives the form —
  // a lot prices per unit and can carry an all-for price, a set cannot.
  const wasMany = isLot(item);
  const [many, setMany] = useState(wasMany);
  const multi = many;
  // no unit may be claimed for the kind to change; the server checks this
  // too, but the form can say so up front instead of after a failed save
  const claimed = units.some((u) => u.status !== "available");

  // ---- the listing's photos: add from the gallery, remove, choose the cover ----
  // Every change is saved the moment it is made, not with the form, and the
  // board hears of it at once. A photo taken out goes back to the gallery
  // (the waiting photos), never lost — the same as deleting a listing.
  const [working, setWorking] = useState(false);
  const [photoErr, setPhotoErr] = useState("");
  const [picking, setPicking] = useState(false);
  const [picked, setPicked] = useState<string[]>([]);  // gallery ids, in tap order

  // the kind as saved, not as the switch below may be showing: a photo joins
  // or leaves the listing that exists, and the switch is applied on save
  const lotNow = !!item.is_lot || units.length !== 1;
  const sorted = [...units].sort((a, b) => a.position - b.position);
  const u0 = sorted[0];
  const views = u0 ? [...(u0.photos ?? [])].sort((a, b) => a.position - b.position) : [];

  /**
   * What the strip shows. A single thing: its own photo (the cover) and its
   * views. A lot: one tile per thing in it, by its own photo — a lot's cover
   * is a collage of them all, so it has no cover to choose.
   */
  type Slot = { key: string; thumb: string; full: string; kind: "cover" | "view" | "unit"; view?: UnitPhoto; unit?: Unit };
  const slots: Slot[] = lotNow
    ? sorted.map((u) => ({ key: u.id, thumb: u.thumb_path, full: u.photo_path, kind: "unit", unit: u }))
    : u0 ? [
        { key: u0.id, thumb: u0.thumb_path, full: u0.photo_path, kind: "cover" },
        ...views.map((v) => ({ key: v.id, thumb: v.thumb_path, full: v.photo_path, kind: "view" as const, view: v })),
      ] : [];

  const commit = (next: Unit[]) => { setUnits(next); onUnitsChanged(next); };
  const withU0 = (patch: Partial<Unit>) => units.map((u) => (u.id === u0.id ? { ...u, ...patch } : u));

  /** puts photos back in the gallery; returns the new rows, or null on failure */
  async function toGallery(paths: { photo_path: string; thumb_path: string }[]) {
    const { data, error } = await supabase.from("staged_photos")
      // only the two paths: what is passed in is a whole unit or view row, and
      // its other fields (id, position, status…) are not columns here — the
      // insert was refused for them and nothing could be taken out
      .insert(paths.map((p) => ({ photo_path: p.photo_path, thumb_path: p.thumb_path, seller_id: item.seller_id })))
      .select("id, photo_path, thumb_path, created_at");
    return error || !data ? null : (data as StagedPhoto[]);
  }
  const undoGallery = (rows: StagedPhoto[]) =>
    supabase.from("staged_photos").delete().in("id", rows.map((r) => r.id));

  async function step(fn: () => Promise<boolean>) {
    if (working) return;
    setWorking(true); setPhotoErr("");
    const ok = await fn().catch(() => false);
    setWorking(false);
    if (!ok) setPhotoErr(t.photoChangeFailed);
  }

  /** take a photo out of the listing, back into the gallery */
  const removeSlot = (s: Slot) => step(async () => {
    if (s.kind === "unit" && s.unit) {
      // a thing in a lot: it and any views it has go back; only while nobody
      // has asked for it, since a request points at it
      const u = s.unit;
      const back = await toGallery([u, ...(u.photos ?? [])]);
      if (!back) return false;
      const { error } = await supabase.from("item_units").delete().eq("id", u.id);
      if (error) { await undoGallery(back); return false; }
      commit(units.filter((x) => x.id !== u.id));
      onGalleryAdded(back);
      return true;
    }
    if (s.kind === "view" && s.view) {
      const v = s.view;
      const back = await toGallery([v]);
      if (!back) return false;
      const { error } = await supabase.from("unit_photos").delete().eq("id", v.id);
      if (error) { await undoGallery(back); return false; }
      commit(withU0({ photos: (u0.photos ?? []).filter((p) => p.id !== v.id) }));
      onGalleryAdded(back);
      return true;
    }
    // the cover of a single thing: the next view takes its place first
    const next = views[0];
    if (!next) return false;
    const back = await toGallery([u0]);
    if (!back) return false;
    const { error: e1 } = await supabase.from("item_units")
      .update({ photo_path: next.photo_path, thumb_path: next.thumb_path }).eq("id", u0.id);
    if (e1) { await undoGallery(back); return false; }
    const { error: e2 } = await supabase.from("unit_photos").delete().eq("id", next.id);
    if (e2) {
      // put the old cover back rather than show the same photo twice
      await supabase.from("item_units").update({ photo_path: u0.photo_path, thumb_path: u0.thumb_path }).eq("id", u0.id);
      await undoGallery(back);
      return false;
    }
    commit(withU0({
      photo_path: next.photo_path, thumb_path: next.thumb_path,
      photos: (u0.photos ?? []).filter((p) => p.id !== next.id),
    }));
    onGalleryAdded(back);
    return true;
  });

  /** a view of a single thing becomes its cover; the old cover takes its place */
  const makeCover = (v: UnitPhoto) => step(async () => {
    const { error: e1 } = await supabase.from("item_units")
      .update({ photo_path: v.photo_path, thumb_path: v.thumb_path }).eq("id", u0.id);
    if (e1) return false;
    const { error: e2 } = await supabase.from("unit_photos")
      .update({ photo_path: u0.photo_path, thumb_path: u0.thumb_path }).eq("id", v.id);
    if (e2) {
      await supabase.from("item_units").update({ photo_path: u0.photo_path, thumb_path: u0.thumb_path }).eq("id", u0.id);
      return false;
    }
    commit(withU0({
      photo_path: v.photo_path, thumb_path: v.thumb_path,
      photos: (u0.photos ?? []).map((p) => (p.id === v.id ? { ...p, photo_path: u0.photo_path, thumb_path: u0.thumb_path } : p)),
    }));
    return true;
  });

  /** the picked gallery photos join the listing, in the order they were tapped */
  const addPicked = () => step(async () => {
    const chosen = picked.map((id) => gallery.find((g) => g.id === id)).filter(Boolean) as StagedPhoto[];
    if (!chosen.length) return true;
    let next: Unit[];
    if (lotNow) {
      // each one more thing in the lot, at the end, for sale
      const from = Math.max(-1, ...units.map((u) => u.position)) + 1;
      const { data, error } = await supabase.from("item_units")
        .insert(chosen.map((g, i) => ({
          item_id: item.id, photo_path: g.photo_path, thumb_path: g.thumb_path, position: from + i, status: "available",
        })))
        .select("id, item_id, photo_path, thumb_path, position, status");
      if (error || !data) return false;
      next = [...units, ...(data as Unit[]).map((u) => ({ ...u, photos: [] }))];
    } else {
      // further views of the one thing, after the ones it has
      const from = Math.max(0, ...views.map((p) => p.position)) + 1;
      const { data, error } = await supabase.from("unit_photos")
        .insert(chosen.map((g, i) => ({
          unit_id: u0.id, photo_path: g.photo_path, thumb_path: g.thumb_path, position: from + i,
        })))
        .select("id, unit_id, photo_path, thumb_path, position");
      if (error || !data) return false;
      next = withU0({ photos: [...(u0.photos ?? []), ...(data as UnitPhoto[])] });
    }
    commit(next);
    // out of the gallery. If this fails the rows linger, but they are in a
    // listing now and the board leaves such rows out when it next loads.
    await supabase.from("staged_photos").delete().in("id", chosen.map((g) => g.id));
    onGalleryTaken(chosen.map((g) => g.id));
    setPicked([]); setPicking(false);
    return true;
  });

  const [f, setF] = useState({
    title: item.title,
    desc: item.description,
    price: item.price > 0 ? String(item.price) : "",
    size: parseSize(item.measurements) as Size,
    tags: item.tags,
  });
  // seeded from the item itself: price 0 is what למסירה means
  const [free, setFree] = useState(item.price === 0);
  const [priceFor, setPriceFor] = useState<"each" | "all">(item.price_for ?? "each");
  const [err, setErr] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState("");  // whatever the server last complained about

  const isFurniture = f.tags.includes("furniture");

  const set = (k: string, v: any) => setF((p) => ({ ...p, [k]: v }));

  const [askSize, setAskSize] = useState(false);
  const sizeRef = useRef<HTMLInputElement>(null);

  /** `sure` is her answer to the measurements question, when it was asked */
  async function submit(sure = false) {
    if (busy) return;

    const e: Record<string, string> = {};
    if (!f.title.trim()) e.title = t.errTitle;
    if (!free && (!f.price || Number(f.price) <= 0)) e.price = t.errPrice;

    if (isFurniture && sizeFilled(f.size) === 0) e.size = t.errSize;
    if (Object.keys(e).length) { setErr(e); return; }
    if (isFurniture && sizeFilled(f.size) < 3 && !sure) { setErr({}); setAskSize(true); return; }

    setErr({}); setSaid(""); setBusy(true);

    // The shape first, on its own, so a refusal leaves the listing exactly as
    // it was. If it succeeds the units are rebuilt server-side, and the board
    // needs the real rows back rather than the ones it is holding.
    let saved = units;
    // one photo is one unit either way: a pile and a single thing differ only
    // in `is_lot`, written below, so there is nothing to rebuild
    if (many !== wasMany && photoCount > 1) {
      const { data: r, error: rErr } = await supabase.rpc("reshape_item", {
        p_item_id: item.id, p_many: many,
      });
      if (rErr || !r?.ok) {
        setBusy(false);
        setSaid(rErr?.message ?? String(r?.error ?? "reshape failed"));
        setErr({ title: r?.error === "in_use" ? t.kindLocked : t.errUpdate });
        return;
      }
      const { data: fresh } = await supabase.from("item_units")
        .select("id, item_id, photo_path, thumb_path, position, status, photos:unit_photos(id, unit_id, photo_path, thumb_path, position)")
        .eq("item_id", item.id).order("position");
      saved = (fresh ?? []) as typeof item.units;
    }


    const { data: updated, error } = await supabase.from("items").update({
      title: f.title.trim(),
      description: f.desc.trim(),
      price: free ? 0 : Math.round(Number(f.price)),
      price_for: many ? priceFor : "each",
      is_lot: many,
      // retired; cleared so an old lot's leftover number cannot resurface
      bundle_price: null,
      tags: f.tags,
      measurements: isFurniture ? formatSize(f.size) : null,
    }).eq("id", item.id)
      .select("id, seller_id, title, description, price, price_for, is_lot, bundle_price, tags, measurements, created_at")
      .single();

    setBusy(false);

    if (error || !updated) {
      // nothing she typed is lost — the form stays open with her input intact
      setSaid(error?.message ?? "update failed");
      setErr({ title: t.errUpdate });
      return;
    }

    // the board's copy of the units is right unless the kind changed, in which
    // case `units` is what the server just rebuilt
    onSaved({ ...updated, units: saved } as Item);
    onClose();
  }

  return (
    // closing mid-change would hide whether it was saved
    <Sheet title={t.editItem} onClose={onClose} busy={busy || working}>
      {/* the photos it has: × takes one back to the gallery, the star makes
          one the cover, and the last tile adds from the gallery */}
      <div className={"gs-pool gs-pool-make gs-edit-photos" + (working ? " working" : "")}>
        {slots.map((sl) => {
          const canRemove = slots.length > 1 && (sl.kind !== "unit" || sl.unit?.status === "available");
          return (
            <div key={sl.key} className="gs-pick-wrap">
              <img src={photoUrl(sl.thumb)} alt="" loading="lazy" />
              {canRemove && (
                <button type="button" className="gs-pick-del gs-edit-del" title={t.removeFromItem}
                  aria-label={t.removeFromItem} disabled={busy || working} onClick={() => removeSlot(sl)}>
                  <svg viewBox="0 0 24 24" width="12" height="12" aria-hidden="true">
                    <path d="M6 6l12 12M18 6L6 18" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
                  </svg>
                </button>
              )}
              {!lotNow && slots.length > 1 && (
                <button type="button" className={"gs-pick-del gs-pick-star" + (sl.kind === "cover" ? " on" : "")}
                  aria-pressed={sl.kind === "cover"} aria-label={t.makeCover} title={t.makeCover}
                  disabled={busy || working || sl.kind === "cover"}
                  onClick={() => sl.view && makeCover(sl.view)}>
                  <svg viewBox="0 0 24 24" width="11" height="11" aria-hidden="true">
                    <path d="M12 3.2l2.6 5.5 6 .8-4.4 4.1 1.1 6-5.3-2.9-5.3 2.9 1.1-6-4.4-4.1 6-.8z"
                      fill={sl.kind === "cover" ? "currentColor" : "none"} stroke="currentColor" strokeWidth="2" strokeLinejoin="round" />
                  </svg>
                  {sl.kind === "cover" && <span>{t.cover}</span>}
                </button>
              )}
            </div>
          );
        })}
        {!picking && (
          <button type="button" className="gs-add-tile" onClick={() => setPicking(true)}
            disabled={busy || working} aria-label={t.addPhoto}>
            <span className="gs-add-plus" aria-hidden="true">+</span>
            <span>{t.addPhoto}</span>
          </button>
        )}
      </div>

      {/* the gallery, to pick from: tap to choose, tap again to un-choose */}
      {picking && (
        <div className="gs-edit-gallery">
          <span className="gs-label">{gallery.length ? t.addFromGallery : t.galleryEmpty}</span>
          {gallery.length > 0 && (
            <div className="gs-pool gs-pool-make">
              {gallery.map((g) => {
                const at = picked.indexOf(g.id);
                return (
                  <button key={g.id} type="button" aria-pressed={at >= 0}
                    className={"gs-pick" + (at >= 0 ? " on" : "")} disabled={working}
                    onClick={() => setPicked((p) => (p.includes(g.id) ? p.filter((x) => x !== g.id) : [...p, g.id]))}>
                    <img src={photoUrl(g.thumb_path)} alt="" loading="lazy" />
                    {at >= 0 && <span className="gs-pick-n">{at + 1}</span>}
                  </button>
                );
              })}
            </div>
          )}
          <div className="gs-ask-btns">
            {picked.length > 0 && (
              <button className="gs-btn gs-btn-orange" onClick={addPicked} disabled={working}>
                {working ? t.saving : t.addNPhotos(picked.length)}
              </button>
            )}
            <button className="gs-btn" onClick={() => { setPicking(false); setPicked([]); }} disabled={working}>
              {t.cancel}
            </button>
          </div>
        </div>
      )}
      {photoErr && <span className="gs-err gs-err-row">{photoErr}</span>}

      {/* a listing with several units prices per item; a single one just has a price */}
      {/* The same question CreateItem asks, asked again — only while nobody
          holds a unit, since reshaping a claimed unit would either orphan the
          request or hand the buyer something else. */}
      {photoCount > 0 && (
        <>
          <span className="gs-label">{t.oneOrMany(photoCount)}</span>
          <div className="gs-choices" role="radiogroup" aria-label={t.oneOrMany(photoCount)}>
            <button type="button" role="radio" aria-checked={!many}
              className={"gs-choice" + (!many ? " on" : "") + (claimed ? " locked" : "")}
              disabled={busy || claimed} onClick={() => setMany(false)}>
              {t.oneThing}
            </button>
            <button type="button" role="radio" aria-checked={many}
              className={"gs-choice" + (many ? " on" : "") + (claimed ? " locked" : "")}
              disabled={busy || claimed} onClick={() => setMany(true)}>
              {t.manyThings(photoCount)}
            </button>
          </div>
          {claimed && <p className="gs-hint gs-hint-lock">{t.kindLocked}</p>}
        </>
      )}

      {/* One row: the name, then the price-or-free pill — the boxes say what
          goes in them, so no labels over them; the sheet has to fit a phone
          screen without scrolling when there is one photo. */}
      <div className="gs-namerow">
        <input className={"gs-input" + (err.title ? " bad" : "")} value={f.title}
          placeholder={t.whatIsIt} aria-label={t.whatIsIt} disabled={busy}
          onChange={(e) => set("title", e.target.value)} />
        {/* price or free: two halves of one pill, the picked one in yellow.
            Typing a number is picking the price, so it un-picks "free" by
            itself; picking "free" empties the number. */}
        <div className={"gs-priceor" + (free ? " free" : "") + (err.price ? " bad" : "")}>
          <label className="gs-priceor-price">
            <span className="gs-priceor-cur" aria-hidden="true">₪</span>
            <input value={free ? "" : f.price} placeholder={t.price} aria-label={t.price}
              inputMode="numeric" pattern="[0-9]*" disabled={busy}
              onFocus={() => setFree(false)}
              onChange={(e) => { setFree(false); set("price", e.target.value.replace(/\D/g, "")); }} />
          </label>
          <button type="button" className="gs-priceor-free" aria-pressed={free}
            disabled={busy} onClick={() => { set("price", ""); setFree(true); }}>
            {t.freeToggle}
          </button>
        </div>
        {/* each box's complaint right under that box: the name's under the
            name, the price's under the price */}
        {(err.title === t.errTitle || err.price) && (
          <>
            <span className="gs-err gs-err-cell">{err.title === t.errTitle && err.title}</span>
            <span className="gs-err gs-err-cell">{err.price}</span>
          </>
        )}
      </div>
      {/* anything else — the save failing — has the whole width */}
      {err.title && err.title !== t.errTitle && <span className="gs-err gs-err-row">{err.title}</span>}

      {/* a lot's one number, and what it covers: each photo, or the pile.
          A small switch under the price, no label — the two options are
          the whole explanation. The final number is settled on WhatsApp. */}
      {many && !free && (
        <div className="gs-seg gs-seg-sm" role="radiogroup" aria-label={t.priceForLabel}>
          <label className={"gs-seg-opt" + (priceFor === "each" ? " on" : "")}>
            <input type="radio" name="gs-pricefor" checked={priceFor === "each"}
              disabled={busy} onChange={() => setPriceFor("each")} />
            {t.priceForEach}
          </label>
          <label className={"gs-seg-opt" + (priceFor === "all" ? " on" : "")}>
            <input type="radio" name="gs-pricefor" checked={priceFor === "all"}
              disabled={busy} onChange={() => setPriceFor("all")} />
            {t.priceForAll}
          </label>
        </div>
      )}

      <textarea className={"gs-input gs-desc" + (err.desc ? " bad" : "")} rows={2} value={f.desc}
        placeholder={t.description} aria-label={t.description} disabled={busy}
        onChange={(e) => set("desc", e.target.value)} />
      {err.desc && <span className="gs-err gs-err-row">{err.desc}</span>}

      <TagPicker known={knownTags} chosen={f.tags} onChange={(tags) => set("tags", tags)}
        onMade={onTagMade} onDropped={onTagDropped} />

      {isFurniture && (
        <SizeFields value={f.size} err={err.size} firstRef={sizeRef}
          onChange={(v) => { set("size", v); setAskSize(false); }} />
      )}

      {said && <p className="gs-hint">{t.serverSaid} <span dir="ltr">{said}</span></p>}

      {askSize ? (
        <div className="gs-ask">
          <p>{t.sizeAsk}</p>
          <div className="gs-ask-btns">
            <button className="gs-btn gs-btn-orange" onClick={() => { setAskSize(false); submit(true); }}>{t.sizeAskYes}</button>
            <button className="gs-btn" onClick={() => { setAskSize(false); sizeRef.current?.focus(); }}>{t.sizeAskNo}</button>
          </div>
        </div>
      ) : (
        <button className="gs-btn gs-btn-orange gs-btn-wide" onClick={() => submit()} disabled={busy || working}>
          {busy ? t.saving : t.saveChanges}
        </button>
      )}
    </Sheet>
  );
}
