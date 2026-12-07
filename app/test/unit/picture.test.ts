// Profile pictures, app side: the signing message is byte-identical to pow-web's; the upload sends only
// png / jpeg / webp up to 2 MB; the picture shows on the chip, the card, the profile page and the leaderboard.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { pictureMessage } from "../../src/lib/picture.ts";

const APP = fileURLToPath(new URL("../../", import.meta.url));
const read = (rel: string) => readFileSync(APP + rel, "utf8");

describe("profile pictures (app)", () => {
  it("the signing message matches pow-web byte for byte", async () => {
    const web = await import("../../../services/web/src/picture.ts");
    const a = { domain: "pow.markets", cluster: "devnet", wallet: "3GwjMVMhrh8BNpC82miT5B9EYasmWnYtaY3NTjgBVRnm", sha256: "ab".repeat(32), issuedAt: 1796000000 };
    assert.deepEqual(Buffer.from(pictureMessage(a)), Buffer.from(web.pictureMessage(a)));
    assert.match(new TextDecoder().decode(pictureMessage(a)), /^pow\.markets picture v1\n/);
  });
  it("upload: any readable photo is cropped and shrunk first, saved on pick; the wallet signs the file's SHA-256", () => {
    const p = read("src/components/PictureEdit.tsx");
    assert.match(p, /const FIT_PX = 512;/);
    assert.match(p, /await createImageBitmap\(f\)/);
    assert.match(p, /PICTURE_TYPES\.includes\(b\.type\) && b\.size <= PICTURE_MAX_BYTES/);
    assert.match(p, /setFile\(pic\);\s*await save\(pic\);/);
    assert.match(p, /crypto\.subtle\.digest\("SHA-256", bytes\)/);
    assert.match(p, /accept="image\/\*"/);
    assert.doesNotMatch(p, /Save picture/);
  });
  it("shown on the chip, the card, the profile page and the leaderboard", () => {
    assert.match(read("src/components/Layout.tsx"), /picture=\{nick\.data\?\.picture \?\? null\}/);
    assert.match(read("src/components/TopBar.tsx"), /<img className="avatar" src=\{p\.picture\}/);
    assert.match(read("src/components/ProfileCard.tsx"), /<img className="pcard-av" src=\{d\.picture\}/);
    assert.match(read("src/pages/u/index.tsx"), /<img className="prof-av" src=\{d\.picture\}/);
    assert.match(read("src/pages/season/index.tsx"), /<img className="lb-av" src=\{r\.picture\}/);
  });
});
