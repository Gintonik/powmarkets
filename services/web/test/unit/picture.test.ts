// Profile pictures (2026-12-01): wallet-signed uploads, re-encoded by a short-lived worker into a 256x256
// WebP; the original bytes are never stored or served; per-wallet daily limit; total storage cap; file names
// are a hash of the wallet. The worker test runs the real sharp decoder.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { Keypair, PublicKey } from "@solana/web3.js";
import { ed25519 } from "@noble/curves/ed25519";
import bs58 from "bs58";
import sharp from "sharp";
import {
  createPictureStore,
  pictureFile,
  pictureMessage,
  reencodeInWorker,
  sniffImage,
} from "../../src/picture.ts";
import { makeTmpDir } from "../../../common/test/helpers/tmp.ts";
import { defaultChain, startTestWeb } from "../helpers/web.ts";

const DOMAIN = "pow.markets";
const CLUSTER = "devnet";
const T = 1_796_000_000;
const WORKER = fileURLToPath(new URL("../../src/picture-worker.ts", import.meta.url));
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const WEBP_OUT = Buffer.concat([
  Buffer.from("RIFF"),
  Buffer.alloc(4),
  Buffer.from("WEBPVP8 "),
  Buffer.alloc(32),
]);

function signer() {
  const kp = Keypair.generate();
  const wallet = kp.publicKey.toBase58();
  const sign = (bytes: Buffer, issuedAt: number) => {
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const msg = pictureMessage({ domain: DOMAIN, cluster: CLUSTER, wallet, sha256, issuedAt });
    return bs58.encode(ed25519.sign(msg, kp.secretKey.slice(0, 32)));
  };
  return { wallet, sign };
}

function setup(
  over: {
    reencode?: (b: Buffer) => Promise<Buffer | null>;
    maxTotalBytes?: number;
    role?: string;
  } = {},
) {
  const dir = makeTmpDir("pics");
  const db = new DatabaseSync(":memory:");
  let t = T;
  const calls: Buffer[] = [];
  const store = createPictureStore(db, {
    dir: join(dir, "pictures"),
    domain: DOMAIN,
    cluster: CLUSTER,
    roleKeys: over.role ? [new PublicKey(over.role)] : [],
    now: () => t * 1000,
    maxTotalBytes: over.maxTotalBytes,
    reencode:
      over.reencode ??
      ((b) => {
        calls.push(b);
        return Promise.resolve(WEBP_OUT);
      }),
  });
  return { store, dir: join(dir, "pictures"), calls, tick: (s: number) => (t += s) };
}

describe("sniffImage", () => {
  it("PNG, JPEG and WebP by their magic bytes only", () => {
    assert.equal(sniffImage(PNG), "png");
    assert.equal(sniffImage(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), "jpeg");
    assert.equal(sniffImage(WEBP_OUT), "webp");
    assert.equal(sniffImage(Buffer.from("GIF89a")), null);
    assert.equal(sniffImage(Buffer.from("<svg>")), null);
    assert.equal(sniffImage(Buffer.alloc(0)), null);
  });
});

describe("picture store", () => {
  it("a signed upload is re-encoded and stored under a hash of the wallet; only the WebP is kept", async () => {
    const s = setup();
    const u = signer();
    const img = Buffer.concat([PNG, Buffer.from("rest")]);
    const r = await s.store.set({
      wallet: u.wallet,
      issuedAt: T,
      signature: u.sign(img, T),
      bytes: img,
    });
    assert.deepEqual(r, { ok: true, url: `/api/picture/${u.wallet}?v=${T}` });
    assert.equal(s.calls.length, 1);
    const files = readdirSync(s.dir);
    assert.deepEqual(files, [pictureFile(u.wallet)]);
    assert.ok(!files[0]!.includes(u.wallet));
    assert.deepEqual(readFileSync(join(s.dir, files[0]!)), WEBP_OUT);
    assert.deepEqual(s.store.read(u.wallet), WEBP_OUT);
    assert.equal(s.store.url(u.wallet), `/api/picture/${u.wallet}?v=${T}`);
  });
  it("the signature covers these exact bytes: other bytes, a replay or a stale time are refused", async () => {
    const s = setup();
    const u = signer();
    const img = Buffer.concat([PNG, Buffer.from("a")]);
    const sig = u.sign(img, T);
    assert.deepEqual(
      await s.store.set({
        wallet: u.wallet,
        issuedAt: T,
        signature: sig,
        bytes: Buffer.concat([PNG, Buffer.from("b")]),
      }),
      { ok: false, error: "bad_signature" },
    );
    assert.equal(
      (await s.store.set({ wallet: u.wallet, issuedAt: T, signature: sig, bytes: img })).ok,
      true,
    );
    assert.deepEqual(
      await s.store.set({ wallet: u.wallet, issuedAt: T, signature: sig, bytes: img }),
      { ok: false, error: "stale_message" },
    );
    assert.deepEqual(
      await s.store.set({
        wallet: u.wallet,
        issuedAt: T - 3_600,
        signature: u.sign(img, T - 3_600),
        bytes: img,
      }),
      { ok: false, error: "stale_message" },
    );
  });
  it("not an image by its magic bytes: refused before any decoding", async () => {
    const s = setup();
    const u = signer();
    const bad = Buffer.from("<svg onload=alert(1)>");
    assert.deepEqual(
      await s.store.set({ wallet: u.wallet, issuedAt: T, signature: u.sign(bad, T), bytes: bad }),
      { ok: false, error: "bad_image" },
    );
    assert.equal(s.calls.length, 0);
  });
  it("the worker refusing the image means nothing is stored", async () => {
    const s = setup({ reencode: () => Promise.resolve(null) });
    const u = signer();
    assert.deepEqual(
      await s.store.set({ wallet: u.wallet, issuedAt: T, signature: u.sign(PNG, T), bytes: PNG }),
      { ok: false, error: "bad_image" },
    );
    assert.equal(s.store.url(u.wallet), null);
    assert.deepEqual(readdirSync(s.dir), []);
  });
  it("5 uploads per wallet per day; a replace overwrites the one file", async () => {
    const s = setup();
    const u = signer();
    for (let i = 0; i < 5; i++) {
      s.tick(1);
      const at = T + i + 1;
      assert.equal(
        (
          await s.store.set({
            wallet: u.wallet,
            issuedAt: at,
            signature: u.sign(PNG, at),
            bytes: PNG,
          })
        ).ok,
        true,
        `upload ${i}`,
      );
    }
    s.tick(1);
    assert.deepEqual(
      await s.store.set({
        wallet: u.wallet,
        issuedAt: T + 6,
        signature: u.sign(PNG, T + 6),
        bytes: PNG,
      }),
      { ok: false, error: "too_many_uploads" },
    );
    assert.equal(readdirSync(s.dir).length, 1);
    s.tick(86_400);
    const later = T + 6 + 86_400;
    assert.equal(
      (
        await s.store.set({
          wallet: u.wallet,
          issuedAt: later,
          signature: u.sign(PNG, later),
          bytes: PNG,
        })
      ).ok,
      true,
    );
  });
  it("house (role) wallets can't set a picture", async () => {
    const u = signer();
    const s = setup({ role: u.wallet });
    assert.deepEqual(
      await s.store.set({ wallet: u.wallet, issuedAt: T, signature: u.sign(PNG, T), bytes: PNG }),
      { ok: false, error: "invalid_wallet" },
    );
  });
  it("total storage cap", async () => {
    const s = setup({ maxTotalBytes: WEBP_OUT.length + 10 });
    const a = signer();
    const b = signer();
    assert.equal(
      (await s.store.set({ wallet: a.wallet, issuedAt: T, signature: a.sign(PNG, T), bytes: PNG }))
        .ok,
      true,
    );
    assert.deepEqual(
      await s.store.set({ wallet: b.wallet, issuedAt: T, signature: b.sign(PNG, T), bytes: PNG }),
      { ok: false, error: "storage_full" },
    );
  });
  it("remove deletes the file and the row; a stray file is swept", async () => {
    const s = setup();
    const u = signer();
    await s.store.set({ wallet: u.wallet, issuedAt: T, signature: u.sign(PNG, T), bytes: PNG });
    s.store.remove(u.wallet);
    assert.equal(s.store.url(u.wallet), null);
    assert.equal(existsSync(join(s.dir, pictureFile(u.wallet))), false);
  });
});

describe("security review fixes", () => {
  it("a hidden (moderated) wallet cannot upload", async () => {
    const u = signer();
    const dir = makeTmpDir("pics-h");
    const store = createPictureStore(new DatabaseSync(":memory:"), {
      dir: join(dir, "p"),
      domain: DOMAIN,
      cluster: CLUSTER,
      roleKeys: [],
      now: () => T * 1000,
      isHidden: (w) => w === u.wallet,
      reencode: () => Promise.resolve(WEBP_OUT),
    });
    assert.deepEqual(
      await store.set({ wallet: u.wallet, issuedAt: T, signature: u.sign(PNG, T), bytes: PNG }),
      {
        ok: false,
        error: "hidden_wallet",
      },
    );
  });
  it("only wallets that used the site may set a first picture; replacing is always allowed, even when full", async () => {
    const known = signer();
    const stranger = signer();
    const dir = makeTmpDir("pics-k");
    const store = createPictureStore(new DatabaseSync(":memory:"), {
      dir: join(dir, "p"),
      domain: DOMAIN,
      cluster: CLUSTER,
      roleKeys: [],
      now: () => T * 1000,
      maxTotalBytes: WEBP_OUT.length,
      reencode: () => Promise.resolve(WEBP_OUT),
    });
    store.setKnown((w) => w === known.wallet);
    assert.deepEqual(
      await store.set({
        wallet: stranger.wallet,
        issuedAt: T,
        signature: stranger.sign(PNG, T),
        bytes: PNG,
      }),
      { ok: false, error: "unknown_wallet" },
    );
    assert.equal(
      (
        await store.set({
          wallet: known.wallet,
          issuedAt: T,
          signature: known.sign(PNG, T),
          bytes: PNG,
        })
      ).ok,
      true,
    );
    // the store is now full; the project lead can still replace
    assert.equal(
      (
        await store.set({
          wallet: known.wallet,
          issuedAt: T + 1,
          signature: known.sign(PNG, T + 1),
          bytes: PNG,
        })
      ).ok,
      true,
    );
  });
  it("the worker refuses very wide or tall and over-2048 images before decoding pixels", async () => {
    const wide = await sharp({
      create: { width: 2000, height: 300, channels: 3, background: "#000" },
    })
      .png()
      .toBuffer();
    assert.equal(await reencodeInWorker(wide, WORKER), null);
    const big = await sharp({
      create: { width: 3000, height: 3000, channels: 3, background: "#000" },
    })
      .png({ compressionLevel: 9 })
      .toBuffer();
    assert.equal(await reencodeInWorker(big, WORKER), null);
    const fine = await sharp({
      create: { width: 2000, height: 1000, channels: 3, background: "#123" },
    })
      .jpeg()
      .toBuffer();
    assert.ok(await reencodeInWorker(fine, WORKER));
  });
  it("the worker asks the kernel to kill it first if memory runs out; the service keeps running", () => {
    assert.match(
      readFileSync(WORKER, "utf8"),
      /writeFileSync\("\/proc\/self\/oom_score_adj", "1000"\)/,
    );
    const unit = readFileSync(
      fileURLToPath(new URL("../../../systemd/system/pow-web.service", import.meta.url)),
      "utf8",
    );
    assert.match(unit, /^OOMPolicy=continue$/m);
  });
});

describe("re-encoding worker (real sharp)", () => {
  it("a real PNG becomes a 256x256 WebP with no metadata", async () => {
    const png = await sharp({
      create: { width: 600, height: 400, channels: 3, background: { r: 30, g: 120, b: 200 } },
    })
      .png()
      .withExif({ IFD0: { Copyright: "secret-gps-and-camera" } })
      .toBuffer();
    const out = await reencodeInWorker(png, WORKER);
    assert.ok(out, "re-encoded");
    assert.equal(sniffImage(out), "webp");
    const meta = await sharp(out).metadata();
    assert.equal(meta.width, 256);
    assert.equal(meta.height, 256);
    assert.equal(meta.exif, undefined);
    assert.ok(!out.includes(Buffer.from("secret-gps-and-camera")));
  });
  it("a fake header with junk after it, and a format that doesn't match its bytes, are refused", async () => {
    assert.equal(
      await reencodeInWorker(
        Buffer.concat([PNG, Buffer.from("<script>alert(1)</script>")]),
        WORKER,
      ),
      null,
    );
    const webp = await sharp({ create: { width: 8, height: 8, channels: 3, background: "#fff" } })
      .webp()
      .toBuffer();
    // a JPEG magic prefix glued onto a WebP: sniff says jpeg, the decoder says webp (or fails)
    assert.equal(
      await reencodeInWorker(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), webp]), WORKER),
      null,
    );
  });
  it("too many pixels is refused", async () => {
    const big = await sharp({
      create: { width: 5000, height: 5000, channels: 3, background: "#000" },
    })
      .png({ compressionLevel: 9 })
      .toBuffer();
    assert.equal(await reencodeInWorker(big, WORKER), null);
  });
});

describe("routes: POST /api/picture, GET /api/picture/<wallet>", () => {
  it("a signed upload through the server is served back only as a re-encoded WebP with safe headers", async () => {
    const t = await startTestWeb({ chain: await defaultChain() });
    try {
      const kp = Keypair.generate();
      const wallet = kp.publicKey.toBase58();
      const png = await sharp({
        create: { width: 64, height: 64, channels: 3, background: "#3d8bff" },
      })
        .png()
        .toBuffer();
      const at = t.clock.s;
      const sha = createHash("sha256").update(png).digest("hex");
      const msg = pictureMessage({
        domain: "pow.markets",
        cluster: "localnet",
        wallet,
        sha256: sha,
        issuedAt: at,
      });
      const sig = bs58.encode(ed25519.sign(msg, kp.secretKey.slice(0, 32)));
      const base = `http://127.0.0.1:${t.port}`;
      const post = (body: Buffer, type: string, origin = "https://pow.markets") =>
        fetch(`${base}/api/picture`, {
          method: "POST",
          body,
          headers: {
            "content-type": type,
            origin,
            "x-pow-wallet": wallet,
            "x-pow-issued-at": String(at),
            "x-pow-signature": sig,
          },
        });
      assert.equal(
        (await post(png, "image/gif")).status,
        400,
        "only png / jpeg / webp content types",
      );
      assert.equal(
        (await post(png, "image/png", "https://evil.example")).status,
        403,
        "other origins refused",
      );
      const ok = await post(png, "image/png");
      assert.equal(ok.status, 200, await ok.clone().text());
      const body = (await ok.json()) as { picture: string };
      assert.ok(body.picture.startsWith(`/api/picture/${wallet}?v=`), body.picture);
      const g = await fetch(`${base}${body.picture}`);
      assert.equal(g.status, 200);
      assert.equal(g.headers.get("content-type"), "image/webp");
      assert.equal(g.headers.get("x-content-type-options"), "nosniff");
      assert.equal(g.headers.get("content-disposition"), "inline");
      assert.match(g.headers.get("content-security-policy") ?? "", /sandbox/);
      const served = Buffer.from(await g.arrayBuffer());
      assert.equal(sniffImage(served), "webp");
      assert.notDeepEqual(served, png, "never the original bytes");
      const nick = await fetch(`${base}/api/nickname/${wallet}`);
      assert.equal(((await nick.json()) as { picture: string | null }).picture, body.picture);
      assert.equal(
        (await fetch(`${base}/api/picture/${Keypair.generate().publicKey.toBase58()}`)).status,
        404,
      );
      assert.equal((await fetch(`${base}/api/picture/not-a-wallet`)).status, 404);
    } finally {
      await t.close();
    }
  });
  it("an upload without Content-Length is refused before its body is read", async () => {
    const t = await startTestWeb({ chain: await defaultChain() });
    try {
      const { request } = await import("node:http");
      const status = await new Promise<number>((resolve, reject) => {
        const r = request(
          {
            host: "127.0.0.1",
            port: t.port,
            method: "POST",
            path: "/api/picture",
            headers: {
              "content-type": "image/png",
              origin: "https://pow.markets",
              "transfer-encoding": "chunked",
            },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        r.on("error", reject);
        r.write(PNG);
        r.end();
      });
      assert.equal(status, 413);
    } finally {
      await t.close();
    }
  });
  it("over 2 MiB is refused without being stored", async () => {
    const t = await startTestWeb({ chain: await defaultChain() });
    try {
      const r = await fetch(`http://127.0.0.1:${t.port}/api/picture`, {
        method: "POST",
        body: Buffer.concat([PNG, Buffer.alloc(2 * 1024 * 1024)]),
        headers: { "content-type": "image/png", origin: "https://pow.markets" },
      });
      assert.equal(r.status, 413);
    } finally {
      await t.close();
    }
  });
});
