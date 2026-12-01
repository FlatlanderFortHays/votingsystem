// The county map's logic (DESIGN 15): which configured counties have a shape, how a county is
// coloured and labelled, and the rows of the data table that is the map's accessible alternative.
// The colouring is a plain value (legend + one cell per county + table columns), so the home page
// (registered voters, Phase 4a; turnout in 4b; the winner in 5) and /election (each county tier's
// status) plug in their own. Pure: no DOM, no Vite, so web/test covers it under plain Node.
import { listCounties, type JurisdictionsConfig, type TierCounts } from '@vs/shared';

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
}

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
