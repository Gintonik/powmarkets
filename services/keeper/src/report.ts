// The report codec moved to services/common/src/report.ts (docs/oracle.md §19.1); this path keeps the keeper's
// and the admin tools' imports working.
export {
  buildReport,
  parseReport,
  REPORT_DOMAIN_TAG,
  REPORT_LEN,
  reportNonce,
  type ReportFields,
} from "../../common/src/report.ts";
