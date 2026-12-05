"use client";

import React, { useRef, useState } from "react";
import { supabaseBrowser, photoUrl } from "@/lib/supabase-browser";
import { STR } from "@/lib/i18n";
import { isLot, type Item, type Unit, type UnitPhoto } from "@/lib/types";
import { fingerprint, namePrefix, photoExt, prepare, uploadOpts } from "@/lib/images";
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
 * Photos can be added here, straight from the phone, after the listing is
 * made: to a single thing as another view of it, to a lot as one more thing
 * in it — the same rule CreateItem follows. Each is saved the moment it is
 * up, not with the form, and the board hears of it at once.
 */
export default function EditItem({ item, onClose, onSaved, onUnitsChanged, knownTags, onTagMade, onTagDropped }: {
  item: Item;
  onClose: () => void;
  onSaved: (item: Item) => void;
  /** a photo was added and saved: the board's copy of the units, updated */
  onUnitsChanged: (units: Unit[]) => void;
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

  // ---- adding photos ----
  const addRef = useRef<HTMLInputElement>(null);
  const [adding, setAdding] = useState(0);  // photos still on their way up
  const [addErr, setAddErr] = useState("");
  // the kind as saved, not as the switch below may be showing: a new photo
  // joins the listing that exists, and the switch is only applied on save
  const lotNow = !!item.is_lot || units.length !== 1;

  async function addPhotos(e: React.ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? []);
    e.target.value = ""; // so the same photo can be picked again
    if (!files.length || adding) return;
    setAddErr(""); setAdding(files.length);

    const { data: { user } } = await supabase.auth.getUser();
    if (!user) { setAdding(0); setAddErr(t.addPhotoFailed(files.length)); return; }

    let cur = units, bad = 0, lost = 0;
    // one at a time, like the bulk upload: a phone's line copes with that
    for (const file of files) {
      try {
        const out = await prepare(file).catch(() => null);
        if (!out) { bad++; continue; }
        const fp = await fingerprint(file).catch(() => null);
        const stamp = `${namePrefix(fp)}${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const fullPath = `${user.id}/${stamp}.${photoExt(out.full)}`;
        const thumbPath = `${user.id}/${stamp}-thumb.${photoExt(out.thumb)}`;
        const [up1, up2] = await Promise.all([
          supabase.storage.from("photos").upload(fullPath, out.full, uploadOpts(out.full)),
          supabase.storage.from("photos").upload(thumbPath, out.thumb, uploadOpts(out.thumb)),
        ]);
        const drop = () => supabase.storage.from("photos").remove([fullPath, thumbPath]);
        if (up1.error || up2.error) { await drop(); lost++; continue; }

        if (lotNow) {
          // one more thing in the lot, at the end, for sale
          const position = Math.max(-1, ...cur.map((u) => u.position)) + 1;
          const { data, error } = await supabase.from("item_units")
            .insert({ item_id: item.id, photo_path: fullPath, thumb_path: thumbPath, position, status: "available" })
            .select("id, item_id, photo_path, thumb_path, position, status")
            .single();
          if (error || !data) { await drop(); lost++; continue; }
          cur = [...cur, { ...(data as Unit), photos: [] }];
        } else {
          // another view of the one thing, after the ones it has
          const u0 = cur[0];
          const views = u0.photos ?? [];
          const position = Math.max(0, ...views.map((p) => p.position)) + 1;
          const { data, error } = await supabase.from("unit_photos")
            .insert({ unit_id: u0.id, photo_path: fullPath, thumb_path: thumbPath, position })
            .select("id, unit_id, photo_path, thumb_path, position")
            .single();
          if (error || !data) { await drop(); lost++; continue; }
          cur = cur.map((u) => (u.id === u0.id ? { ...u, photos: [...views, data as UnitPhoto] } : u));
        }
        setUnits(cur);
        onUnitsChanged(cur);
      } finally {
        setAdding((n) => Math.max(0, n - 1));
      }
    }
    setAdding(0);
    setAddErr([bad && t.addPhotoRejected(bad), lost && t.addPhotoFailed(lost)].filter(Boolean).join(" "));
  }

  // every photo the listing shows, in order: a thing's views, or a lot's things
  const shown = units.flatMap((u) => [
    { key: u.id, thumb: u.thumb_path },
    ...[...(u.photos ?? [])].sort((a, b) => a.position - b.position).map((p) => ({ key: p.id, thumb: p.thumb_path })),
  ]);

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
    // closing while a photo is going up would hide whether it made it
    <Sheet title={t.editItem} onClose={onClose} busy={busy || adding > 0}>
      {/* the photos it has, and a tile to add more from the phone */}
      <div className="gs-pool gs-pool-make gs-edit-photos">
        {shown.map((p) => <img key={p.key} src={photoUrl(p.thumb)} alt="" loading="lazy" />)}
        <button type="button" className={"gs-add-tile" + (adding ? " busy" : "")}
          onClick={() => addRef.current?.click()} disabled={busy || adding > 0}
          aria-label={t.addPhoto}>
          <span className="gs-add-plus" aria-hidden="true">+</span>
          <span>{adding ? t.addingPhoto : t.addPhoto}</span>
        </button>
      </div>
      <input ref={addRef} type="file" accept="image/*" multiple hidden onChange={addPhotos} />
      {addErr && <span className="gs-err gs-err-row">{addErr}</span>}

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
        <button className="gs-btn gs-btn-orange gs-btn-wide" onClick={() => submit()} disabled={busy || adding > 0}>
          {busy ? t.saving : t.saveChanges}
        </button>
      )}
    </Sheet>
  );
}
