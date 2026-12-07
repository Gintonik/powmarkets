// docs/webapp.md §4.6 (W14): the v1 signed message (golden vectors shared with the app), the
// syntax rule, the skeleton, and the store's checks 3–12 in order with their exact errors: wallet,
// syntax, freshness, replay, signature (one changed byte), hidden wallet, reserved/blocked skeleton,
// skeleton uniqueness incl. the 7-day hold, the 24 h change cooldown, hide/unhide.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Keypair, PublicKey } from "@solana/web3.js";
import bs58 from "bs58";
import {
  NICKNAME_RE,
  RESERVED_SKELETON_PARTS,
  createNicknameStore,
  nicknameMessage,
  skeleton,
} from "../../src/nickname.ts";
import { openDb } from "../../../common/src/db.ts";
import { makeTmpDir } from "../../../common/test/helpers/tmp.ts";
import { pdas, signDetached } from "../../../common/test/helpers/program.ts";
import { TestClock } from "../helpers/web.ts";

const DOMAIN = "pow.markets";
const CLUSTER = "devnet";
const DAY = 86_400;

/** The v1 message, written from the spec text (independent of the module). */
function refMessage(
  wallet: string,
  nickname: string,
  issuedAt: number,
  domain = DOMAIN,
  cluster = CLUSTER,
): Uint8Array {
  return Buffer.from(
    `pow.markets nickname v1\ndomain: ${domain}\ncluster: ${cluster}\nwallet: ${wallet}\nnickname: ${nickname}\nissued_at: ${issuedAt}\n`,
    "utf8",
  );
}
function signed(kp: Keypair, nickname: string, issuedAt: number, msg?: Uint8Array) {
  const m = msg ?? refMessage(kp.publicKey.toBase58(), nickname, issuedAt);
  return {
    wallet: kp.publicKey.toBase58(),
    nickname,
    issued_at: issuedAt,
    signature: bs58.encode(signDetached(m, kp)),
  };
}

const ROLE = Keypair.generate();
let n = 0;
function store(o: { clock?: TestClock; blocked?: string[] } = {}) {
  const clock = o.clock ?? new TestClock();
  const db = openDb(join(makeTmpDir("nick"), `web-${n++}.sqlite`));
  const s = createNicknameStore(db, {
    now: clock.now,
    blockedWords: o.blocked ?? ["badword"],
    roleKeys: [ROLE.publicKey],
    domain: DOMAIN,
    cluster: CLUSTER,
  });
  return { s, clock, db };
}
function err(r: ReturnType<ReturnType<typeof store>["s"]["set"]>, code: string): void {
  if (r.ok) assert.fail(`expected ${code}, got ${JSON.stringify(r)}`);
  assert.equal(r.error, code, JSON.stringify(r));
}

describe("nicknameMessage golden vectors (shared with the app)", () => {
  const fx = JSON.parse(
    readFileSync(new URL("../fixtures/nickname-v1.json", import.meta.url), "utf8"),
  ) as {
    vectors: {
      domain: string;
      cluster: string;
      wallet: string;
      nickname: string;
      issuedAt: number;
      message_hex: string;
    }[];
  };
  for (const v of fx.vectors) {
    it(`${v.domain} ${v.nickname}`, () => {
      const m = nicknameMessage({
        domain: v.domain,
        cluster: v.cluster,
        wallet: v.wallet,
        nickname: v.nickname,
        issuedAt: v.issuedAt,
      });
      assert.equal(Buffer.from(m).toString("hex"), v.message_hex);
    });
  }
});

describe("NICKNAME_RE ^[A-Za-z0-9_]{3,20}$", () => {
  for (const ok of ["abc", "A_1", "x".repeat(20), "Snow_Hound_2026"])
    it(`${ok} ok`, () => {
      assert.ok(NICKNAME_RE.test(ok));
    });
  for (const bad of [
    "ab",
    "x".repeat(21),
    "snow hound",
    "snöw",
    "Ѕnow" /* Cyrillic S */,
    "snow😀",
    "snow-hound",
    "snow.",
    "",
    "abc\n",
  ])
    it(`${JSON.stringify(bad)} refused`, () => {
      assert.ok(!NICKNAME_RE.test(bad));
    });
});

describe("skeleton", () => {
  it("lowercase; 0→o, 1→l, i→l, 3→e, 5→s; _ removed", () => {
    assert.equal(skeleton("P0wderHound"), skeleton("powderhound"));
    assert.equal(skeleton("Sn0w_Hound"), "snowhound");
    assert.equal(skeleton("SKI1"), "skll");
    assert.equal(skeleton("Pr3551"), "pressl");
    assert.equal(skeleton("I_l_1"), "lll");
  });
  it("RESERVED_SKELETON_PARTS = skeletons of the §4.6 step 9 list", () => {
    const list = [
      "admin",
      "pow",
      "powmarket",
      "powmarkets",
      "official",
      "support",
      "moderator",
      "mod",
      "team",
      "staff",
      "system",
      "keeper",
      "faucet",
      "relay",
      "oracle",
    ];
    assert.deepEqual([...RESERVED_SKELETON_PARTS].sort(), list.map((w) => skeleton(w)).sort());
  });
});

describe("store: happy path", () => {
  it("set then get; first set needs no cooldown", () => {
    const { s, clock } = store();
    const kp = Keypair.generate();
    const r = s.set(signed(kp, "PowderHound", clock.s));
    assert.deepEqual(r, { ok: true, nickname: "PowderHound" });
    assert.equal(s.get(kp.publicKey.toBase58()), "PowderHound");
    assert.equal(s.get(Keypair.generate().publicKey.toBase58()), null);
  });
});

describe("store check 3: wallet (invalid_wallet)", () => {
  const { s, clock } = store();
  it("not base58 / wrong length / off-curve PDA / role key", () => {
    const base = signed(Keypair.generate(), "SnowHound", clock.s);
    err(s.set({ ...base, wallet: "0OIl" }), "invalid_wallet");
    err(s.set({ ...base, wallet: bs58.encode(new Uint8Array(31).fill(1)) }), "invalid_wallet");
    err(s.set({ ...base, wallet: bs58.encode(new Uint8Array(33).fill(1)) }), "invalid_wallet");
    const pda: PublicKey = pdas.config()[0];
    err(s.set({ ...base, wallet: pda.toBase58() }), "invalid_wallet");
    err(s.set(signed(ROLE, "SnowHound", clock.s)), "invalid_wallet");
  });
  it("comes before the nickname syntax check", () => {
    err(s.set({ ...signed(Keypair.generate(), "x", clock.s), wallet: "bad" }), "invalid_wallet");
  });
});

describe("store check 4: syntax (invalid_nickname)", () => {
  it("refused, and before freshness", () => {
    const { s, clock } = store();
    const kp = Keypair.generate();
    err(s.set(signed(kp, "ab", clock.s)), "invalid_nickname");
    err(s.set(signed(kp, "Ѕnow", clock.s)), "invalid_nickname");
    err(s.set(signed(kp, "snow hound", clock.s - 10_000)), "invalid_nickname");
  });
});

describe("store check 5: freshness (stale_message)", () => {
  it("now − 600 and now + 60 accepted; −601 and +61 refused", () => {
    const { s, clock } = store();
    err(s.set(signed(Keypair.generate(), "SnowHoundA", clock.s - 601)), "stale_message");
    err(s.set(signed(Keypair.generate(), "SnowHoundB", clock.s + 61)), "stale_message");
    assert.equal(s.set(signed(Keypair.generate(), "SnowHoundC", clock.s - 600)).ok, true);
    assert.equal(s.set(signed(Keypair.generate(), "SnowHoundD", clock.s + 60)).ok, true);
  });
  it("before the signature check", () => {
    const { s, clock } = store();
    const r = signed(Keypair.generate(), "SnowHound", clock.s - 601);
    err(s.set({ ...r, signature: bs58.encode(new Uint8Array(64)) }), "stale_message");
  });
});

describe("store check 6: replay (stale_message)", () => {
  it("the same issued_at again, or an older one, is refused", () => {
    const { s, clock } = store();
    const kp = Keypair.generate();
    const first = signed(kp, "SnowHound", clock.s);
    assert.equal(s.set(first).ok, true);
    err(s.set(first), "stale_message");
    // same issued_at with another name, and an older (still fresh) issued_at: both replays
    err(s.set(signed(kp, "OtherName", first.issued_at)), "stale_message");
    err(s.set(signed(kp, "OtherName", first.issued_at - 1)), "stale_message");
  });
});

describe("store check 7: signature (bad_signature)", () => {
  const { s, clock } = store();
  const kp = Keypair.generate();
  it("a signature over a message with one changed byte", () => {
    const m = Buffer.from(refMessage(kp.publicKey.toBase58(), "SnowHound", clock.s));
    const i = m.length - 2;
    m.writeUInt8(m.readUInt8(i) ^ 1, i);
    err(s.set(signed(kp, "SnowHound", clock.s, m)), "bad_signature");
  });
  it("another domain or cluster in the message", () => {
    err(
      s.set(
        signed(
          kp,
          "SnowHound",
          clock.s,
          refMessage(kp.publicKey.toBase58(), "SnowHound", clock.s, "evil.example"),
        ),
      ),
      "bad_signature",
    );
    err(
      s.set(
        signed(
          kp,
          "SnowHound",
          clock.s,
          refMessage(kp.publicKey.toBase58(), "SnowHound", clock.s, DOMAIN, "mainnet-beta"),
        ),
      ),
      "bad_signature",
    );
  });
  it("signed by another key", () => {
    const other = Keypair.generate();
    const r = signed(
      other,
      "SnowHound",
      clock.s,
      refMessage(kp.publicKey.toBase58(), "SnowHound", clock.s),
    );
    err(s.set({ ...r, wallet: kp.publicKey.toBase58() }), "bad_signature");
  });
  it("malformed signature", () => {
    const r = signed(kp, "SnowHound", clock.s);
    err(s.set({ ...r, signature: bs58.encode(new Uint8Array(63)) }), "bad_signature");
  });
  it("a refused signature does not consume the issued_at (the real one still works)", () => {
    assert.equal(s.set(signed(kp, "SnowHound", clock.s)).ok, true);
  });
});

describe("store check 8: hidden wallet (hidden_wallet)", () => {
  it("hide releases the name and blocks setting; unhide allows it again", () => {
    const { s, clock } = store();
    const kp = Keypair.generate();
    const w = kp.publicKey.toBase58();
    assert.equal(s.set(signed(kp, "SnowHound", clock.s)).ok, true);
    s.hide(w);
    assert.equal(s.get(w), null);
    clock.advanceSeconds(1);
    err(s.set(signed(kp, "OtherName", clock.s)), "hidden_wallet");
    s.unhide(w);
    clock.advanceSeconds(2 * DAY);
    assert.equal(s.set(signed(kp, "OtherName", clock.s)).ok, true);
  });
  it("comes before the reserved-name check", () => {
    const { s, clock } = store();
    const kp = Keypair.generate();
    s.hide(kp.publicKey.toBase58());
    err(s.set(signed(kp, "TheAdmin", clock.s)), "hidden_wallet");
  });
});

// Step 9 (amended ruling 2026-11-30): tokens split only at `_` and lower→upper; each token (and each
// adjacent pair) compared by skeleton and by the skeleton with trailing digits removed. Blocked words: substring of the
// whole-name skeleton.
describe("store check 9: reserved and blocked names", () => {
  for (const name of [
    "Admin",
    "ADMIN",
    "Adm1n",
    "SUPP0RT",
    "re1ay",
    "TheAdmin_",
    "MOD_x",
    "Mod3",
    "0fficial",
    "Faucet",
    "Keeper1",
    "Oracle",
    "Pow",
    "Pow_Markets",
    "PowMarkets",
    "Pow_Market",
    "TeamPow",
    "Snow_Staff",
  ])
    it(`${name} → reserved_name`, () => {
      const { s, clock } = store();
      err(s.set(signed(Keypair.generate(), name, clock.s)), "reserved_name");
    });
  for (const name of [
    "PowderHound",
    "SteamBoat",
    "Steam3",
    "Teamwork",
    "Modern",
    "Admiral",
    "Snowpow",
  ])
    it(`${name} → allowed (no reserved whole token or pair)`, () => {
      const { s, clock } = store();
      assert.deepEqual(s.set(signed(Keypair.generate(), name, clock.s)), {
        ok: true,
        nickname: name,
      });
    });
  it("a blocked word as a substring of the skeleton → blocked_name", () => {
    // ("darn" would contain "rn", which the R12 skeleton maps to "m"; "heck" has no mapped letters)
    const { s, clock } = store({ blocked: ["heck"] });
    err(s.set(signed(Keypair.generate(), "ItsHeckCold", clock.s)), "blocked_name");
    err(s.set(signed(Keypair.generate(), "H_E_C_K", clock.s)), "blocked_name");
  });
});

describe("store check 10: skeleton uniqueness (nickname_taken)", () => {
  it("ignoring case and look-alikes: PowderHound vs P0wderHound and powderhound (§9 example)", () => {
    const { s, clock } = store();
    assert.equal(s.set(signed(Keypair.generate(), "PowderHound", clock.s)).ok, true);
    err(s.set(signed(Keypair.generate(), "P0wderHound", clock.s)), "nickname_taken");
    err(s.set(signed(Keypair.generate(), "powderhound", clock.s)), "nickname_taken");
    err(s.set(signed(Keypair.generate(), "Powder_Hound", clock.s)), "nickname_taken");
  });
  it("released by another wallet: held for 7 days (−1 s taken, +1 s free)", () => {
    const { s, clock } = store();
    const a = Keypair.generate();
    const b = Keypair.generate();
    assert.equal(s.set(signed(a, "SnowHound", clock.s)).ok, true);
    clock.advanceSeconds(DAY);
    assert.equal(s.set(signed(a, "OtherName", clock.s)).ok, true); // releases snowhound now
    const releasedAt = clock.s;
    clock.ms = (releasedAt + 7 * DAY - 1) * 1000;
    err(s.set(signed(b, "SNOWHOUND", clock.s)), "nickname_taken");
    clock.ms = (releasedAt + 7 * DAY + 1) * 1000;
    assert.deepEqual(s.set(signed(b, "SNOWHOUND", clock.s)), { ok: true, nickname: "SNOWHOUND" });
  });
  it("comes before the change cooldown", () => {
    const { s, clock } = store();
    const a = Keypair.generate();
    const b = Keypair.generate();
    assert.equal(s.set(signed(a, "SnowHound", clock.s)).ok, true);
    assert.equal(s.set(signed(b, "FirstName", clock.s)).ok, true);
    clock.advanceSeconds(1);
    err(s.set(signed(b, "sn0whound", clock.s)), "nickname_taken");
  });
});

describe("store check 11: one change per 24 h (change_cooldown)", () => {
  it("24 h − 1 s refused with retry_after_s = 1; at 24 h accepted", () => {
    const { s, clock } = store();
    const kp = Keypair.generate();
    const t0 = clock.s;
    assert.equal(s.set(signed(kp, "FirstName", t0)).ok, true);
    clock.ms = (t0 + DAY - 1) * 1000;
    const r = s.set(signed(kp, "SecondName", clock.s));
    err(r, "change_cooldown");
    if (!r.ok) assert.equal(r.retry_after_s, 1);
    clock.ms = (t0 + DAY) * 1000;
    assert.deepEqual(s.set(signed(kp, "SecondName", clock.s)), {
      ok: true,
      nickname: "SecondName",
    });
    assert.equal(s.get(kp.publicKey.toBase58()), "SecondName");
  });
  it("right after a change retry_after_s = 86400", () => {
    const { s, clock } = store();
    const kp = Keypair.generate();
    assert.equal(s.set(signed(kp, "FirstName", clock.s)).ok, true);
    clock.advanceSeconds(1);
    const r = s.set(signed(kp, "SecondName", clock.s));
    err(r, "change_cooldown");
    if (!r.ok) assert.equal(r.retry_after_s, DAY - 1);
  });
});

describe("store check 12: what is stored", () => {
  it("the row keeps the signed message and signature; the old skeleton goes to nickname_history", () => {
    const { s, clock, db } = store();
    const kp = Keypair.generate();
    const req = signed(kp, "FirstName", clock.s);
    assert.equal(s.set(req).ok, true);
    const tables = (
      db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]
    ).map((r) => r.name);
    assert.ok(tables.includes("nickname_history"), tables.join(","));
    const all = JSON.stringify(
      tables.flatMap((t) => db.prepare(`SELECT * FROM "${t}"`).all() as Record<string, unknown>[]),
      (_k: string, v: unknown): unknown =>
        v instanceof Uint8Array ? Buffer.from(v).toString("utf8") : v,
    );
    assert.ok(all.includes(req.signature), "signature stored");
    assert.ok(all.includes("pow.markets nickname v1"), "message stored");
    clock.advanceSeconds(DAY);
    assert.equal(s.set(signed(kp, "SecondName", clock.s)).ok, true);
    const hist = db.prepare('SELECT * FROM "nickname_history"').all() as Record<string, unknown>[];
    assert.ok(JSON.stringify(hist).includes("flrstname"), JSON.stringify(hist));
  });
});
