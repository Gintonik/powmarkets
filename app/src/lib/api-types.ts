// Type-only mirror of the pow-web API (docs/webapp.md §3.4, §3.5, §3.7, §3.8, §4.7). No runtime code.
// u64 amounts and ids are decimal strings; unix times are numbers.

export type Outcome = "Yes" | "No" | "Void";
export type MarketStatus = "Created" | "Trading" | "Proposed" | "Disputed" | "Finalized";
export type Phase =
  | "opening"
  | "open"
  | "paused"
  | "waiting"
  | "result_in"
  | "challenged"
  | "settled_yes"
  | "settled_no"
  | "called_off";
export type RulesStatus = "ok" | "mismatch" | "unknown_source" | "source_not_enabled";
export type UnitsHint = "us" | "metric";
export type SnowStatus =
  | "reported"
  | "waiting_first_report"
  | "feed_stale"
  | "feed_unavailable"
  | "settled";

export interface ApiError {
  error: string;
  message: string;
  retry_after_s?: number;
}

export interface ApiConfig {
  cluster: string;
  genesis_hash: string;
  program_id: string;
  usdc_mint: string;
  fee_vault: string;
  config: {
    fee_bps: number;
    protocol_fee_share_bps: number;
    dispute_window: number;
    dispute_bond: string;
    paused: boolean;
  };
  relay: { enabled: boolean; fee_payer: string | null; max_cu_price_micro_lamports?: number };
}

/** `latest` carries the source's own text verbatim (value_text, stamp_as_printed). */
export interface SnowLatest {
  value_mm: number;
  day: string;
  page_updated_at: number | null;
  fetched_at: number;
  value_text: string;
  /** null when the resort's page prints no time */
  stamp_as_printed: string | null;
  /** True when the day is pending or disagreeing, not locked yet. */
  not_locked?: boolean;
}

export interface SnowSoFar {
  status: SnowStatus;
  window_total_mm: number | null;
  days_reported: number;
  days_in_window: number | null;
  latest: SnowLatest | null;
  /** null while the market is open (the station is private until Finalized). */
  source_name: string | null;
  usual_update_local: string | null;
  base_depth_mm: number | null;
  powscout: { value_mm: number; stamp: number } | null;
  feed_generated_at: number | null;
  is_live: boolean;
  /** D39: numbers from the display recorder; this market settles by hand, not by the checkers. */
  settles_by_hand?: boolean;
  /** Depth markets: today's gain counts until the day closes (08:00); the number can still change. */
  provisional?: boolean;
  /** Counted window days with their numbers (display only), for the per-day chips. */
  days?: { day: string; mm: number }[];
  /** Depth markets: the station's latest snow depth (display only). */
  depth_now_mm?: number | null;
  /** Depth markets: the "measured so far" line (pow-web readings.ts measuredLine): [unix s, mm so far] from the
   *  window start to the latest reading, and one mark per counted day at its end (the day chips' numbers). */
  measured?: {
    line: [number, number][];
    marks: { day: string; at: number; mm: number; total_mm: number }[];
  } | null;
}

/** While a market is open the API sends only tz, place, region, units_hint and metric (the station is private until
 *  the market is Finalized); the other fields come once it is. */
export interface SourceBlock {
  name?: string;
  url?: string;
  publisher?: string;
  kind?: string;
  tz: string;
  short_name?: string | null;
  field_label?: string | null;
  place: string | null;
  region: string | null;
  units_hint: UnitsHint | null;
  /** "HN_SUM" (new snow) or "DEPTH_GAIN" (summed daily depth rises at a station). */
  metric?: string;
  station?: { name: string; network: string; elevation_m: number; lat: number; lon: number } | null;
  /** Display only: the station line, shown as an (i) on cards and in "Settles from". */
  station_note?: string | null;
}

export interface MarketSummary {
  market_id: string;
  address: string;
  resort: string;
  status: MarketStatus;
  phase: Phase;
  outcome: Outcome | null;
  threshold_mm: number;
  window_start: number;
  window_end: number;
  /** "YYYY-MM-DD": the window's first / last measuring day as the source labels it; null without confirmed rules. */
  first_day?: string | null;
  last_day?: string | null;
  /** null while the market is open (the station is private until Finalized). */
  source_id: number | null;
  opening_p_bps: number;
  low_confidence: boolean;
  fee_bps: number;
  protocol_fee_share_bps: number;
  dispute_window: number;
  dispute_bond: string;
  y: string;
  n: string;
  total_shares: string;
  price_yes_bps: number | null;
  report: null | {
    outcome: "Yes" | "No";
    value_mm: number;
    observed_until: number;
    proposed_at: number;
    dispute_deadline: number;
  };
  dispute: null | { disputer: string; disputed_at: number; ruling_deadline: number };
  volume_usdc: string | null;
  rules_status: RulesStatus;
  source: SourceBlock | null;
  /** The market's map pin (the resort); null unless the rules are confirmed. */
  resort_point?: { lat: number; lon: number } | null;
  snow_so_far: SnowSoFar;
}

export interface MarketsResponse {
  chain_now: number;
  slot: number;
  paused: boolean;
  stale: boolean;
  markets: MarketSummary[];
}

export interface MarketDetail extends MarketSummary {
  rules_text: string | null;
  rules_hash: string;
  window_days: { date: string; start: number; end: number }[] | null;
  price_history: [number, number][];
  /** false: a hidden market (kept off the lists; its page works, unlisted). */
  listed?: boolean;
  /** Response envelope fields are repeated on the single-market route. */
  chain_now?: number;
  stale?: boolean;
}

export interface ForecastModel {
  model: string;
  total_cm: number | null;
  cumulative_cm: number[];
}
export interface ForecastResponse {
  status: "ok" | "stale" | "unavailable" | "not_applicable";
  fetched_at: number | null;
  models?: ForecastModel[];
  ensemble?: {
    totals_cm: number[];
    p10_cm: number;
    p50_cm: number;
    p90_cm: number;
    clear_count: number;
    cumulative_cm: number[][];
  } | null;
  blend_cm?: number | null;
  moved_24h_cm?: number | null;
  day_parts?: {
    date: string;
    morning_cm: number;
    afternoon_cm: number;
    night_cm: number;
    freezing_level_m: number | null;
  }[];
  steps?: number[];
}

export interface RegionInfo {
  name: string;
  code: string;
  in_season: boolean;
  season_label: string;
}

export interface LeaderboardRow {
  rank: number;
  display_name: string;
  nickname: string | null;
  wallet_tag: string;
  wallet: string;
  picture?: string | null;
  profit_usdc: string;
  powder_cm: number;
  bets: number;
  right: number;
}
export interface LeaderboardResponse {
  season: string;
  label: string;
  starts_at: number;
  ends_at: number;
  board: "profit" | "powder";
  computed_at: number;
  indexed_through_slot: number;
  seasons: { id: string; label: string }[];
  rows: LeaderboardRow[];
}

export interface WalletResponse {
  wallet: string;
  nickname: string | null;
  /** "/api/picture/<wallet>?v=…" or null (profile picture). */
  picture?: string | null;
  /** Unix seconds of the first indexed trade or claim (profiles). */
  joined_at?: number | null;
  /** Realized P&L: settled markets, micro-USD (profiles). */
  realized_usdc?: string;
  indexed_through_slot: number;
  season: { id?: string; label?: string; profit_usdc: string; powder_cm: number; bets: number; right: number };
  markets: {
    market_id: string;
    paid_usdc: string;
    received_usdc: string;
    settled: boolean;
    profit_usdc: string | null;
    /** The market's season id (by window_end), null if the market is unknown. */
    season_id?: string | null;
    held_yes_at_settlement: boolean | null;
  }[];
}
