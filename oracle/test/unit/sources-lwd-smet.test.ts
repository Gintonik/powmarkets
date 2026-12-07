// docs/oracle.md §20.23: the loader rules of an `lwd-smet` entry: the four exact endpoints (tirol, vor, sbg, ooe), the
// one allowed host, attribution (name prefix, publisher, url prefix) per service, the recorded consent (any status but
// retired), units cm, day.ends_at <= 09:00, station id pattern, data_tz refused, hybrid accepted, the lock hash with
// consent, and the engine pin. Written from the spec only.
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { parserFor } from "../../src/adapter.ts";
import {
  DEPTH_ONLY_NETWORKS,
  LWD_SMET_SERVICES,
  lockHash,
  loadSources,
  lwdSmetEndpointFor,
} from "../../src/sources.ts";
import { lockFor, writeDepthSources, type Doc, type Obj } from "../helpers/depth.ts";
import {
  CONSENT,
  OOE,
  OOE_AUTO_ID,
  OOE_PUBLISHER,
  SBG,
  SBG_AUTO_ID,
  SBG_PUBLISHER,
  TIROL,
  TIROL_AUTO_ID,
  TIROL_HYBRID_ID,
  TIROL_ID,
  TIROL_PUBLISHER,
  VOR,
  VOR_AUTO_ID,
  VOR_PUBLISHER,
  endpointOf,
  lwdAutoEntry,
  lwdDoc,
  lwdEntry,
  lwdHybridEntry,
} from "../helpers/lwd-smet.ts";
import { installOfflineFetch } from "../helpers/readers.ts";
import { makeTmpDir } from "../helpers/tmp.ts";

const globalFetchCalls = installOfflineFetch();
after(() => {
  assert.equal(globalFetchCalls(), 0, "globalThis.fetch was called");
});

const dir = makeTmpDir("lwd-sources");
function load(doc: Doc) {
  const f = writeDepthSources(dir, doc, lockFor(doc));
  return loadSources(f.sources, f.lock);
}
const loads = (entries: Obj[]) => load(lwdDoc(entries));
const refuses = (entries: Obj[], re: RegExp): void => {
  assert.throws(() => loads(entries), re);
};
const auto = (
  which: "tirol" | "vor" | "sbg" | "ooe" = "tirol",
  patch: (e: Obj) => void = () => undefined,
): Obj => {
  const e = lwdAutoEntry(which);
  patch(e);
  return e;
};
const st = (e: Obj): Obj => e["station"] as Obj;

describe("§20.23 loader: the four services load (manual, auto, hybrid)", () => {
  it("tirol, vor, sbg, ooe entries load with their engine (one live entry per station)", () => {
    const m = loads([
      lwdEntry("tirol"),
      lwdAutoEntry("vor"),
      lwdAutoEntry("sbg"),
      lwdAutoEntry("ooe"),
    ]);
    for (const id of [VOR_AUTO_ID, SBG_AUTO_ID, OOE_AUTO_ID]) {
      const e = m.get(id)!;
      assert.equal(e.station?.network, "lwd-smet");
      assert.equal(e.parser?.engine, "lwd-smet-hs@1");
      assert.ok(parserFor(e)?.id.startsWith("lwd-smet-hs@1#"));
    }
    assert.deepEqual(m.get(TIROL_ID)!.consent, CONSENT);
    assert.equal(m.get(TIROL_ID)!.parser, undefined);
  });
  it("the automatic and the hybrid entry load", () => {
    const m = loads([lwdHybridEntry()]);
    assert.equal(m.get(TIROL_HYBRID_ID)!.hand_fallback, true);
    assert.equal(m.get(TIROL_HYBRID_ID)!.parser?.engine, "lwd-smet-hs@1");
    assert.ok(loads([lwdAutoEntry("tirol")]).has(TIROL_AUTO_ID));
  });
  it("lwd-smet is a depth-only network", () => {
    assert.ok(DEPTH_ONLY_NETWORKS.includes("lwd-smet"));
  });
  it("the service table and the endpoint builder agree with the spec", () => {
    assert.equal(
      lwdSmetEndpointFor("tirol", "SAUL2"),
      "https://wiski.tirol.gv.at/lawine/grafiken/smet/woche/SAUL2.smet.gz",
    );
    assert.equal(
      lwdSmetEndpointFor("vor", "ZURS1"),
      "https://lawinen.at/smet/vor/woche/ZURS1.smet.gz",
    );
    assert.equal(
      lwdSmetEndpointFor("sbg", "ZWOE1"),
      "https://lawinen.at/smet/sbg/woche/ZWOE1.smet.gz",
    );
    assert.equal(
      lwdSmetEndpointFor("ooe", "KATR1"),
      "https://lawinen.at/smet/ooe/woche/KATR1.smet.gz",
    );
    for (const s of [TIROL, VOR, SBG, OOE])
      assert.equal(lwdSmetEndpointFor(s, "SAUL2"), endpointOf(s, "SAUL2"));
    assert.equal(LWD_SMET_SERVICES.tirol.publisher, TIROL_PUBLISHER);
    assert.equal(LWD_SMET_SERVICES.vor.publisher, VOR_PUBLISHER);
    assert.equal(LWD_SMET_SERVICES.sbg.publisher, SBG_PUBLISHER);
    assert.equal(LWD_SMET_SERVICES.ooe.publisher, OOE_PUBLISHER);
  });
});

describe("§20.23 loader: endpoint and host", () => {
  const bad = (url: string) => (e: Obj) => {
    e["endpoint"] = url;
  };
  for (const [label, url] of [
    [
      "winter instead of woche",
      "https://wiski.tirol.gv.at/lawine/grafiken/smet/winter/SAUL2.smet.gz",
    ],
    ["all", "https://wiski.tirol.gv.at/lawine/grafiken/smet/all/SAUL2.smet.gz"],
    ["a query", `${endpointOf(TIROL, "SAUL2")}?x=1`],
    ["plain-http scheme", endpointOf(TIROL, "SAUL2").replace("https:", "http:")],
    ["another station", endpointOf(TIROL, "SGIG2")],
    ["lawinen.at tir state", "https://lawinen.at/smet/tir/woche/SAUL2.smet.gz"],
    ["lawinen.at ktn state", "https://lawinen.at/smet/ktn/woche/SAUL2.smet.gz"],
    [
      "lawine.tirol.gv.at (robots disallow all)",
      "https://lawine.tirol.gv.at/lawine/grafiken/smet/woche/SAUL2.smet.gz",
    ],
    [
      "hydro.tirol.gv.at (robots disallow all)",
      "https://hydro.tirol.gv.at/smet/woche/SAUL2.smet.gz",
    ],
    ["www.lawinen.at", "https://www.lawinen.at/smet/vor/woche/SAUL2.smet.gz"],
  ] as const)
    it(`refuses ${label}`, () => {
      refuses([auto("tirol", bad(url))], /endpoint|pinned/);
    });
  it("an endpoint of the other host with the first host's allowed_hosts is refused (exactly one host)", () => {
    refuses(
      [
        auto("tirol", (e) => {
          e["endpoint"] = endpointOf(VOR, "SAUL2");
        }),
      ],
      /allowed_hosts|endpoint/,
    );
    refuses(
      [
        auto("vor", (e) => {
          e["allowed_hosts"] = ["wiski.tirol.gv.at"];
        }),
      ],
      /allowed_hosts/,
    );
  });
  it("allowed_hosts must be exactly the one host: both, none, extra are refused", () => {
    for (const hosts of [
      ["wiski.tirol.gv.at", "lawinen.at"],
      [],
      ["wiski.tirol.gv.at", "example.org"],
    ])
      refuses(
        [
          auto("tirol", (e) => {
            e["allowed_hosts"] = hosts;
          }),
        ],
        /allowed_hosts/,
      );
    for (const hosts of [["lawinen.at", "wiski.tirol.gv.at"], [], ["lawinen.at", "example.org"]])
      refuses(
        [
          auto("sbg", (e) => {
            e["allowed_hosts"] = hosts;
          }),
        ],
        /allowed_hosts/,
      );
  });
  it("the station id must be 4-5 upper-case letters and a digit", () => {
    for (const id of ["saul2", "SAU2", "SAULLL2", "SAUL22", "SAUL", "SA UL2", "SAUL2 ", "1AUL2"])
      refuses(
        [
          auto("tirol", (e) => {
            st(e)["station_id"] = id;
            e["endpoint"] = endpointOf(TIROL, id);
          }),
        ],
        /station_id|endpoint/,
      );
    const ok = auto("tirol", (e) => {
      st(e)["station_id"] = "AXLIZ1";
      e["endpoint"] = endpointOf(TIROL, "AXLIZ1");
    });
    loads([ok]);
  });
  it("data_tz is not allowed", () => {
    refuses(
      [
        auto("tirol", (e) => {
          st(e)["data_tz"] = "Etc/GMT-1";
        }),
      ],
      /data_tz/,
    );
  });
});

describe("§20.23 loader: attribution per service", () => {
  it("name prefix: LWD Tirol / LWD Vorarlberg / LWD Salzburg / LWD Oberösterreich", () => {
    for (const [which, wrong] of [
      ["tirol", "Tirol Ulmerhütte"],
      ["tirol", "LWD Vorarlberg Ulmerhütte"],
      ["vor", "LWD Tirol Zürs"],
      ["sbg", "LWD Oberösterreich Zwölferhorn"],
      ["ooe", "LWD Salzburg Katrin"],
    ] as const)
      refuses(
        [
          auto(which, (e) => {
            e["name"] = wrong;
          }),
        ],
        /name/,
      );
  });
  it("publisher must be exact (and differs per service)", () => {
    for (const [which, wrong] of [
      ["tirol", "Land Tirol – LWD Tirol"],
      ["tirol", "LWD Tirol"],
      ["tirol", VOR_PUBLISHER],
      ["vor", TIROL_PUBLISHER],
      ["vor", "LWD Vorarlberg"],
      ["sbg", "LWD Salzburg"],
      ["sbg", OOE_PUBLISHER],
      ["ooe", SBG_PUBLISHER],
    ] as const)
      refuses(
        [
          auto(which, (e) => {
            e["publisher"] = wrong;
          }),
        ],
        /publisher/,
      );
  });
  it("url prefix: lawine.tirol.gv.at for Tirol, lawinen.at for the others", () => {
    refuses(
      [
        auto("tirol", (e) => {
          e["url"] = "https://lawinen.at/";
        }),
      ],
      /url/,
    );
    refuses(
      [
        auto("tirol", (e) => {
          e["url"] = "https://example.org/";
        }),
      ],
      /url/,
    );
    for (const w of ["vor", "sbg", "ooe"] as const)
      refuses(
        [
          auto(w, (e) => {
            e["url"] = "https://lawine.tirol.gv.at/";
          }),
        ],
        /url/,
      );
  });
  it("units must be cm", () => {
    for (const u of ["in", "mm"])
      refuses(
        [
          auto("tirol", (e) => {
            e["units"] = u;
          }),
        ],
        /units/,
      );
  });
});

describe("§20.23 loader: station.name is printable ASCII (pricing files copy it)", () => {
  it("umlauts and other non-ASCII are refused; transliterated names load", () => {
    for (const n of ["Ulmerhütte", "Zürs", "Zwölferhorn", "Tux Joch", "Tab	here"])
      refuses(
        [
          auto("tirol", (e) => {
            st(e)["name"] = n;
          }),
        ],
        /station\.name|printable/,
      );
    loads([
      auto("tirol", (e) => {
        st(e)["name"] = "Ulmerhuette";
      }),
    ]);
  });
});

describe("§20.23 loader: consent", () => {
  it("an enabled entry without consent is refused, for every service", () => {
    for (const w of ["tirol", "vor", "sbg", "ooe"] as const)
      refuses(
        [
          auto(w, (e) => {
            delete e["consent"];
          }),
        ],
        /lwd-smet needs the owner's recorded consent/,
      );
  });
  it("a recording entry without consent is refused too; a retired one loads", () => {
    refuses(
      [
        auto("tirol", (e) => {
          e["status"] = "recording";
          delete e["consent"];
        }),
      ],
      /consent/,
    );
    loads([
      auto("tirol", (e) => {
        e["status"] = "retired";
        delete e["consent"];
      }),
    ]);
  });
  it("consent shape: real date, ref 1-200 characters, no other keys", () => {
    for (const c of [
      { date: "2026-02-30", ref: "x" },
      { date: "04.12.2026", ref: "x" },
      { date: "2026-12-04", ref: "" },
      { date: "2026-12-04", ref: "x".repeat(201) },
      { date: "2026-12-04", ref: "x", extra: 1 },
      { date: "2026-12-04" },
      "yes",
    ])
      refuses(
        [
          auto("tirol", (e) => {
            e["consent"] = c;
          }),
        ],
        /consent/,
      );
    loads([
      auto("tirol", (e) => {
        e["consent"] = { date: "2026-12-04", ref: "x".repeat(200) };
      }),
    ]);
  });
  it("consent is not allowed for other networks", () => {
    const e = auto("tirol");
    const s = st(e);
    s["network"] = "slf-imis";
    refuses([e], /consent|network/);
  });
  it("consent is frozen: it is part of the lock hash, and a lock without it does not match", () => {
    const a = auto("tirol");
    const b = auto("tirol", (e) => {
      e["consent"] = { date: "2026-12-05", ref: "x" };
    });
    assert.notEqual(lockHash(a), lockHash(b));
    const c = auto("tirol");
    delete c["consent"];
    assert.notEqual(lockHash(a), lockHash(c));
  });
});

describe("§20.23 loader: day.ends_at <= 09:00, tz free", () => {
  it("09:00 loads, 09:01 and 10:00 are refused", () => {
    loads([
      auto("tirol", (e) => {
        (e["day"] as Obj)["ends_at"] = "09:00";
      }),
    ]);
    for (const t of ["09:01", "10:00", "12:00"])
      refuses(
        [
          auto("tirol", (e) => {
            (e["day"] as Obj)["ends_at"] = t;
          }),
        ],
        /ends_at/,
      );
  });
  it("Europe/Vienna, Europe/Rome, Europe/Zurich all load", () => {
    for (const tz of ["Europe/Vienna", "Europe/Rome", "Europe/Zurich"])
      loads([
        auto("tirol", (e) => {
          e["tz"] = tz;
          (e["day"] as Obj)["tz"] = tz;
        }),
      ]);
  });
});
