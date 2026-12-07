"use client";
// Profile picture upload (2026-12-01). The wallet signs the file's SHA-256 (no transaction, nothing to pay);
// pow-web re-encodes it to a 256x256 WebP and never keeps the original.
// 2026-12-07 (a big phone photo failed to upload): any photo the browser can read is cropped square and shrunk here
// first (so a big phone photo is fine), and it saves as soon as it is picked: no second save button
// to miss before pressing Done.
import { useEffect, useState } from "react";
import { config } from "../generated/config.ts";
import { ApiFail, apiUpload } from "../client/api.ts";
import { useApp } from "../client/app.tsx";
import { base58 } from "../client/fmt.ts";
import { useSession } from "../client/session.tsx";
import { PICTURE_MAX_BYTES, PICTURE_TYPES, pictureMessage } from "../lib/picture.ts";
import { withWalletTimeout } from "../lib/standard-sign.ts";
import { walletErrorText } from "../lib/wallet-errors.ts";

/** A wallet window left unanswered (or a wallet that never replies) ends here with a message, never silence. */
const SIGN_WAIT_MS = 60_000;
/** The square we send: twice what is shown, so it stays sharp; pow-web makes the 256x256 WebP. */
const FIT_PX = 512;
export const PICTURE_TEXT = {
  noFile: "Choose a picture first.",
  signedOut: "Sign in first, then save your picture.",
  cantSign: "This wallet can't sign messages, so it can't set a picture. Try another wallet.",
  noAnswer: "Your wallet didn't answer, so the picture wasn't saved. Close the wallet window, then try again.",
  failed: "Couldn't save that picture. Try again.",
  unreadable: "We couldn't read that picture. Try a JPEG or PNG (a screenshot works).",
} as const;

const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");

function toBlob(c: HTMLCanvasElement, type: string): Promise<Blob | null> {
  return new Promise((res) => c.toBlob(res, type, 0.9));
}

/** Center-crop to a square and shrink to FIT_PX at most; WebP where the browser can write it, else JPEG. */
async function fitPicture(f: File): Promise<Blob> {
  const bmp = await createImageBitmap(f);
  try {
    const side = Math.min(bmp.width, bmp.height);
    const out = Math.max(1, Math.min(FIT_PX, side));
    const c = document.createElement("canvas");
    c.width = out;
    c.height = out;
    const ctx = c.getContext("2d");
    if (!ctx) throw new Error("no canvas");
    ctx.drawImage(bmp, (bmp.width - side) / 2, (bmp.height - side) / 2, side, side, 0, 0, out, out);
    for (const type of ["image/webp", "image/jpeg"]) {
      const b = await toBlob(c, type);
      if (b && PICTURE_TYPES.includes(b.type) && b.size <= PICTURE_MAX_BYTES) return b;
    }
    throw new Error("could not encode");
  } finally {
    bmp.close();
  }
}

export function PictureEdit({ current, onSaved }: { current: string | null; onSaved: () => void }) {
  const session = useSession();
  const { address, toast } = useApp();
  const [file, setFile] = useState<Blob | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    if (!file) return setPreview(null);
    const u = URL.createObjectURL(file);
    setPreview(u);
    return () => URL.revokeObjectURL(u);
  }, [file]);

  const pick = async (f: File | undefined) => {
    setErr(null);
    if (!f) return;
    let pic: Blob;
    try {
      pic = await fitPicture(f);
    } catch {
      setFile(null);
      setErr(PICTURE_TEXT.unreadable);
      return;
    }
    setFile(pic);
    await save(pic);
  };

  // Every way out of save() ends in the toast or a visible message (2026-12-06: "saves and nothing happens").
  const save = async (pic: Blob | null) => {
    if (!pic) {
      setErr(PICTURE_TEXT.noFile);
      return;
    }
    if (!address) {
      setErr(PICTURE_TEXT.signedOut);
      return;
    }
    if (!session.canSignMessages) {
      setErr(PICTURE_TEXT.cantSign);
      return;
    }
    setBusy(true);
    setErr(null);
    try {
      const bytes = new Uint8Array(await pic.arrayBuffer());
      const sha256 = hex(await crypto.subtle.digest("SHA-256", bytes));
      const issuedAt = Math.floor(Date.now() / 1000);
      const msg = pictureMessage({ domain: new URL(config.siteOrigin).host, cluster: config.cluster, wallet: address, sha256, issuedAt });
      let sig: Uint8Array;
      try {
        sig = await withWalletTimeout(session.signMessage(msg), SIGN_WAIT_MS);
      } catch (e) {
        const timedOut = e instanceof Error && e.name === "WalletTimeoutError";
        const why = walletErrorText(e, session.walletName, "message");
        setErr(timedOut ? PICTURE_TEXT.noAnswer : `${why} The picture wasn't saved.`);
        return;
      }
      await apiUpload("/api/picture", bytes, pic.type, {
        "x-pow-wallet": address,
        "x-pow-issued-at": String(issuedAt),
        "x-pow-signature": base58(sig),
      });
      toast("Picture saved.");
      setFile(null);
      onSaved();
    } catch (e) {
      setErr(e instanceof ApiFail && e.body?.message ? e.body.message : PICTURE_TEXT.failed);
    } finally {
      setBusy(false);
    }
  };

  const shown = preview ?? current;
  return (
    <div className="pic-edit">
      <div className="pic-row">
        {shown ? <img className="pic-big" src={shown} alt="" /> : <span className="pic-big pic-empty" aria-hidden="true" />}
        <div className="pic-actions">
          <label className={`btn btn-ghost${busy ? " is-busy" : ""}`}>
            {busy ? "Saving…" : current || preview ? "Choose another picture" : "Choose a picture"}
            <input
              type="file"
              accept="image/*"
              className="sr-only"
              disabled={busy}
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = "";
                void pick(f);
              }}
            />
          </label>
          <span className="fine">Any photo. It saves as soon as you pick it. Shown round.</span>
        </div>
      </div>
      {file && err && !busy && (
        <button className="btn btn-block btn-cta" onClick={() => void save(file)}>
          Try again
        </button>
      )}
      {err && <p role="alert">{err}</p>}
    </div>
  );
}
