// The "$" amount fields (Buy, Sell, liquidity, slippage): one focus frame around "$" and the number.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const APP = fileURLToPath(new URL("../../", import.meta.url));
const read = (rel: string) => readFileSync(APP + rel, "utf8");

describe("amount fields: the focus frame is the wrapper's", () => {
  const css = read("src/styles/pow.css");
  it("no ring on the inner input; the wrapper's border and keyboard ring instead", () => {
    assert.match(css, /\.amt input:focus,\.amt input:focus-visible\{outline:none;box-shadow:none;border:0\}/);
    assert.match(css, /\.amt:focus-within\{border-color:var\(--pow-accent\)\}/);
    assert.match(css, /\.amt:has\(input:focus-visible\)\{outline:2px solid var\(--pow-accent\);outline-offset:2px\}/);
    // after the global input:focus-visible ring, so it wins
    assert.ok(css.indexOf(".amt input:focus,.amt input:focus-visible") > css.indexOf("input:focus-visible,summary:focus-visible"));
  });
  it("every amount field uses the .amt wrapper", () => {
    assert.ok([...read("src/components/TradePanel.tsx").matchAll(/className="amt"/g)].length >= 3);
    assert.match(read("src/components/BackPool.tsx"), /className="amt"/);
  });
});
