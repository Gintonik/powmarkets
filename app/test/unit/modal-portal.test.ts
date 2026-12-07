// Bug report (market 1): "Check your bet" was drawn behind the POW Map thumbnail. The modal rendered
// inside the side column (position: sticky, its own stacking context), so its z-index only counted there. Every
// modal now renders in a portal at body level.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const SRC = fileURLToPath(new URL("../../src/", import.meta.url));
const read = (rel: string) => readFileSync(SRC + rel, "utf8");

describe("modals render above the page", () => {
  it("Modal portals the scrim and dialog to document.body", () => {
    const m = read("components/Modal.tsx");
    assert.match(m, /import \{ createPortal \} from "react-dom";/);
    assert.match(m, /useEffect\(\(\) => setHost\(document\.body\), \[\]\);/);
    assert.match(m, /return createPortal\(\s*<div\s+className="scrim"/);
    assert.match(m, /<\/div>,\s*host,\s*\);/);
  });
  it("the trade confirm uses Modal (so it is portalled too)", () => {
    assert.match(read("components/TradePanel.tsx"), /<Modal onClose=\{onClose\} label=\{isBuy \? "Check your bet" : "Check your sale"\}>/);
  });
  it("the scrim is fixed and above the page's own layers", () => {
    const css = readFileSync(SRC + "styles/mockup.css", "utf8");
    assert.match(css, /\.scrim\{position:fixed;inset:0;[^}]*z-index:40/);
  });
});
