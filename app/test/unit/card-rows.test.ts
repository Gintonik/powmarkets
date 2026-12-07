// Cards side by side line up:
// every market card renders the same five slots in the same order, optional content only at the end of the state
// slot, and the CSS makes each card a subgrid of those rows. The browser check (the Yes buttons' tops across a row
// within 1 px) runs on pow-dev with the screenshots; this pins the structure that makes it hold.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const APP = fileURLToPath(new URL("../../", import.meta.url));
const read = (rel: string) => readFileSync(APP + rel, "utf8");

/** The direct children of the first <article className="card"> … </article>, by their opening tag. */
function slots(src: string): string[] {
  const a = src.indexOf('<article className="card">');
  const b = src.indexOf("</article>", a);
  const body = src.slice(a + '<article className="card">'.length, b);
  const out: string[] = [];
  let depth = 0;
  for (const m of body.matchAll(/<(\/?)([A-Za-z][\w.]*)([^>]*?)(\/?)>|\{[^{}]*&&\s*\(/g)) {
    if (m[2] === undefined) continue;
    const closing = m[1] === "/";
    const selfClosing = m[4] === "/";
    if (closing) depth--;
    else {
      if (depth === 0) out.push(`${m[2]}${/className="([^"]+)"/.exec(m[3] ?? "")?.[1] ? "." + /className="([^"]+)"/.exec(m[3] ?? "")![1] : ""}`);
      if (!selfClosing) depth++;
    }
  }
  return out;
}

describe("card rows", () => {
  it("a market card is always the same five slots", () => {
    const src = read("src/components/MarketCards.tsx");
    assert.deepEqual(slots(src), ["div.card-state", "div.card-head", "YesNoPills", "CardSnow", "div.card-foot"]);
    const card = src.slice(src.indexOf('<article className="card">'), src.indexOf("</article>"));
    // no optional block between the slots: tags and the rules note live in the state slot
    assert.doesNotMatch(card, /className="tags"/);
    const state = card.slice(card.indexOf('<div className="card-state">'), card.indexOf('<div className="card-head">'));
    // the snow slot is brief; "Models disagree" is on the market page only
    assert.doesNotMatch(card, /Models disagree/);
    assert.match(src, /<GoalBar\s+size="card"\s+brief/);
    assert.doesNotMatch(src, /flag=\{/);
    assert.match(state, /It&apos;s dumping/);
    assert.doesNotMatch(card, /Rules not confirmed|confirm this market/);
  });
  it("cards are subgrids of the row's tracks", () => {
    const css = read("src/styles/pow.css");
    assert.match(css, /\.grid>\.card\{display:grid;grid-template-rows:subgrid;grid-row:span 5;/);
    assert.match(css, /\.mini>\.mcard\{grid-template-rows:subgrid;grid-row:span 3;/);
    // the subgrid rules come last, after every older .card rule (night.css, app.css are imported before pow.css)
    const after = css.slice(css.indexOf("/* card rows"));
    assert.ok(after.length > 0 && !/(^|[}\n,])\.card\{/.test(after.replace(/\.grid>\.card\{/g, "")));
  });
  it("a mini card is always three slots", () => {
    const src = read("src/components/MarketCards.tsx");
    const mini = src.slice(src.indexOf('<Link className="mcard"'), src.indexOf("</Link>", src.indexOf('<Link className="mcard"')));
    assert.equal([...mini.matchAll(/\n {6}<div className="(t|s)">/g)].length, 3);
  });
});
