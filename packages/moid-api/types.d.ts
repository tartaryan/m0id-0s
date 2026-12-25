/**
 * moid-api — the shape of the mot hub's answers to a key (Bearer mot_*), shared by
 * the use-moid CLI and @mo/frame. Types hand-written next to contract.mjs; contract.mjs
 * is the authority, this file mirrors it for TypeScript hosts.
 *
 * Sources of every field: `m0s.lines_list` (db/migrations/132), `m0s.keys_list` (132),
 * the billing routes (`/v1/balance`, `/v1/usage`) and `/v1/pricing` as served today.
 */

export interface Mot {
  id: string;
  /** Hub handle; the mail address of the mot is `<handle>@mot.email` unless the handle already has an `@`. */
  handle: string;
  address: string;
  displayName: string | null;
  status: string;
  /** Derived by the hub from heartbeat_at: `live` (≤2 min), `quiet` (≤1 h), `offline`. */
  pulse: "live" | "quiet" | "offline";
  soulVersion: string | null;
  /** Short prefix only — a key value never leaves the hub. */
  keyPrefix: string | null;
}

export interface LinesResponse {
  mots: Mot[];
  raw: unknown;
}

export type KeyStatus = "active" | "revoked" | `expires ${string}`;

export interface KeyRow {
  id: string;
  name: string;
  /** Short prefix only. */
  prefix: string;
  kind: string;
  /** Handle of the mot the key is bound to, when it is. */
  line: string | null;
  status: KeyStatus;
  lastUsed: string | null;
}

export interface KeysResponse {
  keys: KeyRow[];
  /** How many value-carrying fields the guard withheld (sabotage or hub change). Always printed, never the content. */
  withheld: number;
  measuredAt: string | null;
  testCallsLimit: number | null;
  raw: unknown;
}

export interface Balance {
  availableMicros: number;
  heldMicros: number;
  runwayDays: number | null;
}

export interface BalanceResponse {
  balance: Balance;
  raw: unknown;
}

export interface UsageRow {
  id: string;
  label: string | null;
  quantity: number | null;
  amountMicros: number;
}

export interface UsageResponse {
  groupBy: string;
  from: string | null;
  to: string | null;
  rows: UsageRow[];
  raw: unknown;
}

export interface PricingItem {
  label: string;
  unit: string;
  state: string;
  /** Display price in micro-dollars; null when the API lists no price. */
  priceMicros: number | null;
  meterId: string | null;
  meterUnit: string | null;
}

export interface PricingResponse {
  currency: string;
  items: PricingItem[];
  raw: unknown;
}

/** Thrown (or surfaced as `error`) when an answer does not match the contract. */
export declare class ApiContractError extends Error {
  readonly endpoint: string;
  constructor(endpoint: string, message: string);
}
