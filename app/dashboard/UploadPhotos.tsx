"use client";

import React, { useEffect, useRef, useState } from "react";
import { supabaseBrowser } from "@/lib/supabase-browser";
import { STR } from "@/lib/i18n";
import type { StagedPhoto } from "@/lib/types";
import { fingerprint, namePrefix, photoExt, prepare, uploadOpts } from "@/lib/images";
import { Sheet } from "@/components/ui";

/**
 * Bulk upload into the photo pool. Nothing here creates an item — the seller
 * empties her camera roll into `staged_photos` first and decides what is a
 * listing afterwards (Task 5).
 */
export default function UploadPhotos({ onClose, onUploaded, known }:
  {
    onClose: () => void; onUploaded: (photos: StagedPhoto[]) => void;
    /** fingerprints of every photo already on the board, pool and listings */
    known: Set<string>;
  }) {
  const t = STR.he;
  const supabase = supabaseBrowser();
  const fileRef = useRef<HTMLInputElement>(null);

  const [busy, setBusy] = useState(false);
  const [at, setAt] = useState(0);
  const [total, setTotal] = useState(0);
  const [added, setAdded] = useState(0);
  const [rejected, setRejected] = useState(0);
  const [failed, setFailed] = useState(0);
  const [stuck, setStuck] = useState(0);
  // already on the board, so not uploaded twice
  const [skipped, setSkipped] = useState(0);
  // the photos that did not make it, as picked, so she can see which ones
  // and send just those again
  const [lostFiles, setLostFiles] = useState<{ file: File; src: string }[]>([]);
  // their previews are blob URLs: let go of them when the list changes or the sheet closes
  useEffect(() => () => lostFiles.forEach((f) => URL.revokeObjectURL(f.src)), [lostFiles]);

  async function pick(e: React.ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? []);
    e.target.value = ""; // so picking the same photo twice still fires onChange
    if (files.length) await run(files);
  }

  async function run(files: File[]) {
    // Everything that guards re-entry is set here, before the first await.
    // The picker is only disabled while `busy`, so setting it after the
    // getUser() round trip — seconds on the flaky phone this is built for —
    // would let a second pick start a second loop, and the two would upload in
    // parallel and clobber each other's counters. That is precisely what the
    // sequential design exists to prevent.
    setBusy(true);
    setLostFiles([]);
    setTotal(files.length);
    setAt(0); setAdded(0); setRejected(0); setFailed(0); setStuck(0); setSkipped(0);

    const { data: { user } } = await supabase.auth.getUser();
    if (!user) { setBusy(false); setFailed(files.length); setLostFiles(files.map((file) => ({ file, src: URL.createObjectURL(file) }))); return; }

    const done: StagedPhoto[] = [];
    let sent = 0, bad = 0, lost = 0, orphans = 0, dup = 0;
    const lostOnes: File[] = [];
    const fail = (n: number) => { lostOnes.push(files[n]); setFailed(++lost); };
    // this batch's own, too: the same photo picked twice in one go
    const seen = new Set(known);

    /**
     * Compensating delete: the blobs are up but nothing references them.
     *
     * This cannot be made reliable. When the upload failed because the
     * connection died, this delete dies with it, and retrying on a dead line
     * only makes things worse — so the failure is counted and shown rather
     * than swallowed. Blobs stranded this way need a periodic reconciliation
     * sweep of the `photos` bucket against `staged_photos` and `item_units`,
     * which does not exist yet. See SETUP.md.
     */
    const dropBlobs = async (paths: string[]) => {
      const { error } = await supabase.storage.from("photos").remove(paths);
      if (error) { orphans += paths.length; setStuck(orphans); }
    };

    // Strictly sequential, never Promise.all: twenty parallel uploads from a
    // phone stall the connection, and a stalled batch loses every photo
    // instead of some. One bad file is skipped, not fatal to the rest.
    for (let n = 0; n < files.length; n++) {
      // already on the board — in the pool or in a listing: skip it. A photo
      // whose fingerprint can't be taken just goes up unchecked.
      const fp = await fingerprint(files[n]).catch(() => null);
      if (fp && seen.has(fp)) { setSkipped(++dup); continue; }


      // too small (under PHOTO_MIN_WIDTH) or unreadable — count it and move on
      const blobs = await prepare(files[n]).catch(() => null);
      if (!blobs) { setRejected(++bad); continue; }

      // the counter moves only for a photo actually being uploaded, so a batch
      // of rejects never claims to have sent anything
      setAt(++sent);

      const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const fullPath = `${user.id}/${namePrefix(fp)}${stamp}.${photoExt(blobs.full)}`;
      const thumbPath = `${user.id}/${namePrefix(fp)}${stamp}-thumb.${photoExt(blobs.thumb)}`;

      // The two blobs of one photo go together rather than one after the other.
      // This is still one photo at a time — the reason uploads are sequential
      // is to not flood a phone's uplink with twenty at once, and two is not
      // twenty — but it halves the round trips a batch waits through.
      const [up1, up2] = await Promise.all([
        supabase.storage.from("photos").upload(fullPath, blobs.full, uploadOpts(blobs.full)),
        supabase.storage.from("photos").upload(thumbPath, blobs.thumb, uploadOpts(blobs.thumb)),
      ]);
      if (up1.error) {
        // the thumbnail may have landed without it
        if (!up2.error) await dropBlobs([thumbPath]);
        fail(n); continue;
      }

      if (up2.error) {
        // the full-size blob is already up and now references nothing
        await dropBlobs([fullPath]);
        fail(n); continue;
      }

      // The row goes in the moment its blobs land, one photo at a time. If the
      // connection dies at photo 7 of 20, the first six are genuinely saved and
      // waiting in the pool when she reopens the board.
      const cols = "id, photo_path, thumb_path, created_at";
      let { data, error } = await supabase.from("staged_photos")
        .insert({ seller_id: user.id, photo_path: fullPath, thumb_path: thumbPath })
        .select(cols)
        .single();

      if (error || !data) {
        // On a phone's flaky line the row is often saved and only the answer
        // lost ("Load failed"). Deleting the files then would leave a saved
        // photo with nothing behind it, so ask first whether the row is there.
        const check = await supabase.from("staged_photos").select(cols).eq("photo_path", fullPath).maybeSingle();
        if (check.data) { data = check.data; error = null; }
        else {
          // only when the answer is a clear "not there" are the files surely
          // unreferenced; if even asking failed, a stray file is the lesser harm
          if (!check.error) await dropBlobs([fullPath, thumbPath]);
          fail(n);
          continue;
        }
      }

      if (fp) seen.add(fp);
      done.push(data as StagedPhoto);
      setAdded(done.length);
    }

    setBusy(false);
    setLostFiles(lostOnes.map((file) => ({ file, src: URL.createObjectURL(file) })));
    if (done.length) onUploaded(done);

    // A clean run closes itself: the board says how many landed, and the
    // photos are right there. Anything less stays open holding the reason —
    // a toast that fades is no place to learn a photo was too small.
    if (done.length && !bad && !lost && !orphans && !dup) onClose();
  }

  return (
    // closing mid-batch would hide the progress of uploads that keep running,
    // so the × and the scrim are held shut — and look it — until the run ends
    <Sheet title={t.uploadPhotos} onClose={onClose} busy={busy}>
      <input ref={fileRef} type="file" accept="image/*" multiple hidden onChange={pick} />

      <button className="gs-drop" onClick={() => fileRef.current?.click()} disabled={busy}>
        {t.selectPhotos}
        <span className="gs-drop-note">{t.photoNote}</span>
      </button>

      {/* at === 0 while the first photo is still being resized in the browser */}
      {busy && <p className="gs-lead">{at ? t.uploadingN(at, total) : t.loading}</p>}
      {!busy && added > 0 && <p className="gs-lead">{t.photosAdded(added)}</p>}
      {skipped > 0 && <p className="gs-hint">{t.photosSkipped(skipped)}</p>}
      {rejected > 0 && <span className="gs-err">{t.photosRejected(rejected)}</span>}
      {failed > 0 && <span className="gs-err">{t.photosFailed(failed)}</span>}
      {/* which ones, as she picked them, and a way to send just those again */}
      {!busy && lostFiles.length > 0 && (
        <>
          <div className="gs-pool gs-pool-sm gs-lost">
            {lostFiles.map((f) => <img key={f.src} src={f.src} alt="" />)}
          </div>
          <button className="gs-btn gs-btn-orange gs-btn-wide" onClick={() => run(lostFiles.map((f) => f.file))}>
            {t.uploadLostAgain(lostFiles.length)}
          </button>
        </>
      )}
      {stuck > 0 && <span className="gs-err">{t.photosStuck(stuck)}</span>}

      <button className="gs-btn gs-btn-cream gs-btn-wide" onClick={onClose} disabled={busy}>
        {t.close}
      </button>
    </Sheet>
  );
}
