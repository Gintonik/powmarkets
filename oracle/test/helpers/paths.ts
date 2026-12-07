// Absolute paths used by the inbox tests.
import { fileURLToPath } from "node:url";

/** The repository root (…/pow-markets). */
export const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
/** The oracle package root (…/pow-markets/oracle). */
export const ORACLE_ROOT = fileURLToPath(new URL("../../", import.meta.url));
/** The shipped region list (docs/oracle.md §14.4). */
export const REGIONS_YAML = fileURLToPath(new URL("../../../config/regions.yaml", import.meta.url));
/** oracle/src/inbox (static checks). */
export const INBOX_SRC = fileURLToPath(new URL("../../src/inbox/", import.meta.url));
/** oracle/src (v0.9 modules: rules.ts, display.ts). */
export const ORACLE_SRC = fileURLToPath(new URL("../../src/", import.meta.url));
/** oracle/test/fixtures. */
export const FIXTURES = fileURLToPath(new URL("../fixtures/", import.meta.url));
/** oracle/test/golden. */
export const GOLDEN = fileURLToPath(new URL("../golden/", import.meta.url));
