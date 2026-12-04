// The county map's logic (DESIGN 15): which configured counties have a shape, how a county is
// coloured and labelled, and the rows of the data table that is the map's accessible alternative.
// The colouring is a plain value (legend + one cell per county + table columns), so the home page
// (registered voters, Phase 4a; turnout in 4b; the winner in 5) and /election (each county tier's
// status) plug in their own. Phase 5b: any colouring can carry the cheating flags (a red dashed
// outline on top, a legend item, a table column and the reason in each flagged county's text).
// Pure: no DOM, no Vite, so web/test covers it under plain Node.
import { listCounties, type JurisdictionsConfig, type TierCounts } from '@vs/shared';
import { flagTableColumn, shortFlagReasons, type CountyFlags } from './flags.js';

/** The parts of a generated county shape this module reads (web/src/map/counties.generated.ts). */
export interface CountyShapeRef {
  readonly tierId: string;
  readonly d: string;
  readonly labelX: number;
  readonly labelY: number;
}

export interface MapCountyRow<S extends CountyShapeRef = CountyShapeRef> {
  countyId: string;
  name: string; // "Dallas County"
  stateId: string;
  stateName: string; // "State of Texas"
  stateShort: string; // "Texas"
  shape: S | null; // null: on the table only (the test fixture's fictional counties)
}

/** "State of Texas" -> "Texas". */
export function stateShortName(name: string): string {
  return name.replace(/^State of /, '');
}

/** Every configured county in config order, with its shape when the generated map has one. */
export function mapCountyRows<S extends CountyShapeRef>(
  cfg: JurisdictionsConfig,
  shapes: readonly S[],
): MapCountyRow<S>[] {
  const byId = new Map(shapes.map((s) => [s.tierId, s]));
  return listCounties(cfg).map((c) => ({
    countyId: c.id,
    name: c.name,
    stateId: c.stateId,
    stateName: c.stateName,
    stateShort: stateShortName(c.stateName),
    shape: byId.get(c.id) ?? null,
  }));
}

/** Rows grouped by state, states and counties in config order. */
export function groupRowsByState<T extends { stateId: string }>(
  cfg: JurisdictionsConfig,
  rows: readonly T[],
): { stateId: string; stateName: string; rows: T[] }[] {
  return cfg.states
    .map((s) => ({
      stateId: s.id,
      stateName: s.name,
      rows: rows.filter((r) => r.stateId === s.id),
    }))
    .filter((g) => g.rows.length > 0);
}

// ---- colourings ----

/** One legend entry; `key` selects the CSS class `map-fill-<key>`. */
export interface MapLegendItem {
  key: string;
  label: string;
}

/** How one county is drawn and described. `text` completes "Dallas County, Texas: <text>". */
export interface MapCell {
  key: string;
  text: string;
}

/** An extra column of the data table. */
export interface MapColumn {
  header: string;
  value: (countyId: string) => string;
}

export interface MapColouring {
  title: string; // what the colour shows, e.g. "Registered voters"
  legend: MapLegendItem[];
  cell: (countyId: string) => MapCell;
  columns: MapColumn[];
  /** Phase 5b: counties flagged for cheating (drawn with a red dashed outline). */
  flagged?: ReadonlySet<string>;
}

/** The legend text of the flag outline (never colour alone: the cell text says it too). */
export const FLAG_LEGEND_TEXT = 'Red dashed outline: flagged for cheating';

/** The accessible name of a county on the map: "Dallas County, Texas: 130 registered voters". */
export function countyAriaLabel(row: MapCountyRow, cell: MapCell): string {
  return `${row.name}, ${row.stateShort}: ${cell.text}`;
}

const NO_DATA: MapLegendItem = { key: 'none', label: 'No data' };

/** Every county "No data" (the public site, where the tier servers are not deployed). */
export function noDataColouring(title: string): MapColouring {
  return {
    title,
    legend: [NO_DATA],
    cell: () => ({ key: NO_DATA.key, text: 'no data' }),
    columns: [],
  };
}

// ---- registered voters (Phase 4a) ----

export interface RegisteredCounts {
  countyId: string;
  stateRegistry: number | null; // the state's registry count (the reference, DESIGN 11.4)
  countyOwn: number | null; // the county's own count
}

/**
 * Registered voters per county from the tiers' GET /counts answers (keyed by tier id; a missing
 * tier is unreachable). The state's answer lists all its counties; the county's lists itself.
 */
export function registeredCounts(
  cfg: JurisdictionsConfig,
  answers: ReadonlyMap<string, TierCounts>,
): RegisteredCounts[] {
  const pick = (tierId: string, countyId: string): number | null => {
    const answer = answers.get(tierId);
    if (answer === undefined || answer.tier !== tierId) return null;
    return answer.counties.find((c) => c.countyId === countyId)?.registeredVoters ?? null;
  };
  return listCounties(cfg).map((c) => ({
    countyId: c.id,
    stateRegistry: pick(c.stateId, c.id),
    countyOwn: pick(c.id, c.id),
  }));
}

/** The number the map colours by: the state's registry count, else the county's own. */
export function registeredValue(r: RegisteredCounts): number | null {
  return r.stateRegistry ?? r.countyOwn;
}

export const VALUE_STEPS = 5;

export interface ValueBucket {
  key: string; // 'n0' (zero), 'n1'..'n5'
  min: number;
  max: number;
  label: string;
}

/**
 * Equal-width buckets from 1 to the largest value (at most VALUE_STEPS), plus 'n0' for zero.
 * Only buckets up to the one holding the largest value are returned.
 */
export function valueBuckets(values: readonly (number | null)[]): ValueBucket[] {
  const max = Math.max(0, ...values.filter((v): v is number => v !== null));
  const buckets: ValueBucket[] = [{ key: 'n0', min: 0, max: 0, label: '0' }];
  if (max === 0) return buckets;
  const step = Math.ceil(max / VALUE_STEPS);
  for (let i = 1; i <= VALUE_STEPS; i++) {
    const lo = (i - 1) * step + 1;
    const hi = i * step;
    if (lo > max) break;
    buckets.push({ key: `n${i}`, min: lo, max: hi, label: lo === hi ? `${lo}` : `${lo}–${hi}` });
  }
  return buckets;
}

/** The bucket key of one value ('none' for null). */
export function bucketKey(buckets: readonly ValueBucket[], value: number | null): string {
  if (value === null) return NO_DATA.key;
  return buckets.find((b) => value >= b.min && value <= b.max)?.key ?? NO_DATA.key;
}

const plural = (n: number, one: string, many: string): string =>
  `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/** "130 registered voters" / "no data". */
export function registeredText(value: number | null): string {
  return value === null ? 'no data' : plural(value, 'registered voter', 'registered voters');
}

/** The home page colouring: registered voters per county (null counts: nothing answered yet). */
export function registeredColouring(counts: readonly RegisteredCounts[] | null): MapColouring {
  if (counts === null) return noDataColouring('Registered voters');
  const byId = new Map(counts.map((c) => [c.countyId, c]));
  const value = (countyId: string): number | null => {
    const c = byId.get(countyId);
    return c === undefined ? null : registeredValue(c);
  };
  const buckets = valueBuckets(counts.map(registeredValue));
  const legend: MapLegendItem[] = buckets.map((b) => ({ key: b.key, label: b.label }));
  if (counts.some((c) => registeredValue(c) === null)) legend.push(NO_DATA);
  const num = (n: number | null | undefined): string =>
    n === null || n === undefined ? '–' : n.toLocaleString('en-US');
  return {
    title: 'Registered voters',
    legend,
    cell: (countyId) => {
      const v = value(countyId);
      return { key: bucketKey(buckets, v), text: registeredText(v) };
    },
    columns: [
      { header: 'State registry', value: (id) => num(byId.get(id)?.stateRegistry) },
      { header: 'County count', value: (id) => num(byId.get(id)?.countyOwn) },
    ],
  };
}

// ---- turnout (Phase 4b) ----

export interface TurnoutCounts {
  countyId: string;
  /** Ballots (aliases with at least one ballot) for the election, as each tier counts them. */
  ballots: { county: number | null; state: number | null; federal: number | null };
  /** Registered voters: the state's registry count, else the county's own. */
  registered: number | null;
}

/**
 * Ballots and registered voters per county from the tiers' GET /counts?election= answers (keyed by
 * tier id; a missing tier is unreachable). Only counts: per-team numbers stay sealed (DESIGN 11.1).
 */
export function turnoutCounts(
  cfg: JurisdictionsConfig,
  answers: ReadonlyMap<string, TierCounts>,
): TurnoutCounts[] {
  const row = (tierId: string, countyId: string) => {
    const answer = answers.get(tierId);
    if (answer === undefined || answer.tier !== tierId) return undefined;
    return answer.counties.find((c) => c.countyId === countyId);
  };
  return listCounties(cfg).map((c) => {
    const county = row(c.id, c.id);
    const state = row(c.stateId, c.id);
    const federal = row(cfg.federal.id, c.id);
    return {
      countyId: c.id,
      ballots: {
        county: county?.ballotCount ?? null,
        state: state?.ballotCount ?? null,
        federal: federal?.ballotCount ?? null,
      },
      registered: state?.registeredVoters ?? county?.registeredVoters ?? null,
    };
  });
}

/** The ballots the map uses: the county's count, else the state's, else federal's. */
export function turnoutBallots(t: TurnoutCounts): number | null {
  return t.ballots.county ?? t.ballots.state ?? t.ballots.federal;
}

/** Ballots / registered voters (null when either is unknown or nobody is registered). */
export function turnoutValue(t: TurnoutCounts): number | null {
  const ballots = turnoutBallots(t);
  if (ballots === null || t.registered === null || t.registered === 0) return null;
  return ballots / t.registered;
}

export const TURNOUT_LEGEND: readonly MapLegendItem[] = [
  { key: 'n0', label: '0%' },
  { key: 'n1', label: '1–20%' },
  { key: 'n2', label: '21–40%' },
  { key: 'n3', label: '41–60%' },
  { key: 'n4', label: '61–80%' },
  { key: 'n5', label: '81% and more' },
];

/** The bucket of a turnout ratio: n0 = 0, n1 (0, 20%], n2 .. n4 by 20%, n5 above 80%. */
export function turnoutKey(value: number | null): string {
  if (value === null) return NO_DATA.key;
  if (value <= 0) return 'n0';
  if (value <= 0.2) return 'n1';
  if (value <= 0.4) return 'n2';
  if (value <= 0.6) return 'n3';
  if (value <= 0.8) return 'n4';
  return 'n5';
}

/** "42%"; "under 1%" for a small non-zero turnout. */
export function percentText(value: number): string {
  if (value > 0 && value < 0.005) return 'under 1%';
  return `${Math.round(value * 100)}%`;
}

/** "42% turnout (55 ballots, 130 registered voters)". */
export function turnoutText(t: TurnoutCounts): string {
  const value = turnoutValue(t);
  const ballots = turnoutBallots(t);
  if (value === null || ballots === null || t.registered === null) {
    if (ballots !== null) return `${plural(ballots, 'ballot', 'ballots')}, no registered count`;
    return 'no data';
  }
  const counts = `${plural(ballots, 'ballot', 'ballots')}, ${registeredText(t.registered)}`;
  if (value > 1) {
    return `more ballots than registered voters (${percentText(value)}: ${counts})`;
  }
  return `${percentText(value)} turnout (${counts})`;
}

/** The home page colouring once an election is open or later: turnout per county. */
export function turnoutColouring(counts: readonly TurnoutCounts[] | null): MapColouring {
  if (counts === null) return noDataColouring('Turnout');
  const byId = new Map(counts.map((c) => [c.countyId, c]));
  const legend: MapLegendItem[] = [...TURNOUT_LEGEND];
  if (counts.some((c) => turnoutValue(c) === null)) legend.push(NO_DATA);
  const num = (n: number | null | undefined): string =>
    n === null || n === undefined ? '–' : n.toLocaleString('en-US');
  return {
    title: 'Turnout',
    legend,
    cell: (countyId) => {
      const t = byId.get(countyId);
      if (t === undefined) return { key: NO_DATA.key, text: 'no data' };
      return { key: turnoutKey(turnoutValue(t)), text: turnoutText(t) };
    },
    columns: [
      { header: 'County ballots', value: (id) => num(byId.get(id)?.ballots.county) },
      { header: 'State ballots', value: (id) => num(byId.get(id)?.ballots.state) },
      { header: 'Federal ballots', value: (id) => num(byId.get(id)?.ballots.federal) },
      { header: 'Registered (state registry)', value: (id) => num(byId.get(id)?.registered) },
      {
        header: 'Turnout',
        value: (id) => {
          const t = byId.get(id);
          const v = t === undefined ? null : turnoutValue(t);
          return v === null ? '–' : percentText(v);
        },
      },
    ],
  };
}

// ---- tier status (the /election page) ----

/**
 * Colours each county by its own tier's row status on /election. `statuses` maps county tier id to
 * a status key; `labels` gives each key's human text (TIER_ROW_LABELS). Legend: the keys in
 * `order` that occur. A county missing from `statuses` is drawn as 'No data'.
 */
export function statusColouring<K extends string>(
  statuses: ReadonlyMap<string, K> | null,
  labels: Readonly<Record<K, string>>,
  order: readonly K[],
): MapColouring {
  if (statuses === null) return noDataColouring('Tier status');
  const present = new Set(statuses.values());
  const legend: MapLegendItem[] = order
    .filter((k) => present.has(k))
    .map((k) => ({ key: k, label: labels[k] }));
  const cell = (countyId: string): MapCell => {
    const k = statuses.get(countyId);
    return k === undefined
      ? { key: NO_DATA.key, text: 'no data' }
      : { key: k, text: labels[k].toLowerCase() };
  };
  return { title: 'Tier status', legend, cell, columns: [] };
}

// ---- cheating flags (Phase 5b) ----

/**
 * Adds the cheating flags: the red outline set, a legend note, a 'Cheating flag' table column and
 * ", flagged for cheating: <short reasons>" on each flagged county's cell text. With `cfg`, the
 * reasons name the odd tier.
 */
export function withFlags(
  colouring: MapColouring,
  flags: readonly CountyFlags[],
  cfg?: JurisdictionsConfig,
): MapColouring {
  const byId = new Map(flags.map((f) => [f.countyId, f]));
  const flagged = new Set(flags.filter((f) => f.flagged).map((f) => f.countyId));
  return {
    ...colouring,
    flagged,
    cell: (countyId) => {
      const cell = colouring.cell(countyId);
      const f = byId.get(countyId);
      if (f === undefined || !f.flagged) return cell;
      const reasons = shortFlagReasons(cfg, f).join('; ');
      return { ...cell, text: `${cell.text}, flagged for cheating: ${reasons}` };
    },
    columns: [...colouring.columns, flagTableColumn(flags, cfg)],
  };
}
