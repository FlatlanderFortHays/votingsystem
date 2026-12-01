// The county map (DESIGN 15): turns us-atlas's unprojected TopoJSON (US Census Bureau cartographic
// boundaries) into the small projected SVG module the website imports. Every configured county's
// FIPS code is checked against its name and its state's name, so a typo in the config cannot put
// "Dallas County" on the wrong shape. Pure: takes the config and the parsed topology as arguments.
import { geoConicEqualArea, geoPath, type GeoPermissibleObjects } from 'd3-geo';
import type { Feature, FeatureCollection, Geometry } from 'geojson';
import { feature, neighbors } from 'topojson-client';
import type { GeometryCollection, GeometryObject, Topology } from 'topojson-specification';
import type { JurisdictionsConfig } from '@vs/shared';

export const MAP_SOURCE = 'us-atlas@3.0.1 counties-10m.json';

/** viewBox width; the height follows from the configured counties' projected shape. */
export const MAP_WIDTH = 800;
export const MAP_PADDING = 16;
/** Coordinates are rounded to 0.1 viewBox units: sharp enough on screen, small on the wire. */
export const MAP_DIGITS = 1;
/** How far outside the viewBox shapes are clipped (viewBox units). */
const CLIP_MARGIN = 4;
/** The generated module must stay small: it is part of every page load. */
export const MAX_MAP_MODULE_BYTES = 150 * 1024;

export interface MapCountyShape {
  tierId: string;
  fips: string;
  name: string;
  d: string;
  labelX: number;
  labelY: number;
}
export interface MapContextShape {
  fips: string;
  name: string;
  d: string;
}
export interface MapStateShape {
  fips: string;
  stateId: string;
  name: string;
  d: string;
}
export interface MapData {
  viewBox: { width: number; height: number };
  counties: MapCountyShape[];
  context: MapContextShape[];
  states: MapStateShape[];
}

/** A config/atlas disagreement: the generator prints it and exits 1. */
export class MapError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MapError';
  }
}

type NamedGeometry = GeometryObject<{ name?: string }>;

function collection(topology: Topology, name: string): GeometryCollection<{ name?: string }> {
  const obj = topology.objects[name];
  if (obj === undefined || obj.type !== 'GeometryCollection') {
    throw new MapError(`the atlas has no "${name}" geometry collection`);
  }
  return obj as GeometryCollection<{ name?: string }>;
}

/** The `name` property of an atlas geometry ('' when it has none). */
function nameOf(g: { properties?: unknown } | undefined): string {
  const p = g?.properties;
  if (typeof p === 'object' && p !== null && 'name' in p && typeof p.name === 'string')
    return p.name;
  return '';
}

const countyBaseName = (name: string): string => name.replace(/ County$/, '');
const stateBaseName = (name: string): string => name.replace(/^State of /, '');
const round1 = (n: number): number => Math.round(n * 10) / 10;

/**
 * Builds the map data for every configured county with a `fips`: the counties themselves (config
 * order), the unconfigured counties bordering them (grey context), and the outlines of the
 * configured states. Throws MapError when a FIPS code is unknown or names another county or state.
 */
export function buildMapData(cfg: JurisdictionsConfig, topology: Topology): MapData {
  const counties = collection(topology, 'counties');
  const states = collection(topology, 'states');
  const countyIndex = new Map<string, number>();
  counties.geometries.forEach((g, i) => {
    if (g.id !== undefined) countyIndex.set(String(g.id), i);
  });
  const stateById = new Map<string, NamedGeometry>();
  for (const g of states.geometries) if (g.id !== undefined) stateById.set(String(g.id), g);

  // ---- check every configured county against the atlas ----
  const configured: { tierId: string; fips: string; name: string; index: number }[] = [];
  const stateFips = new Map<string, { stateId: string; name: string }>();
  for (const state of cfg.states) {
    for (const county of state.counties) {
      if (county.fips === undefined) continue;
      const index = countyIndex.get(county.fips);
      if (index === undefined) {
        throw new MapError(
          `${county.name} (${county.id}): FIPS ${county.fips} is not in the atlas`,
        );
      }
      const atlasName = nameOf(counties.geometries[index]);
      if (atlasName !== countyBaseName(county.name)) {
        throw new MapError(
          `${county.name} (${county.id}): FIPS ${county.fips} is "${atlasName}" in the atlas, ` +
            `expected "${countyBaseName(county.name)}"`,
        );
      }
      const sf = county.fips.slice(0, 2);
      const stateGeometry = stateById.get(sf);
      const atlasState = stateGeometry === undefined ? undefined : nameOf(stateGeometry);
      if (atlasState !== stateBaseName(state.name)) {
        throw new MapError(
          `${county.name} (${county.id}): FIPS ${county.fips} lies in ` +
            `${atlasState === undefined ? `unknown state ${sf}` : `"${atlasState}"`}, ` +
            `expected "${stateBaseName(state.name)}"`,
        );
      }
      const known = stateFips.get(sf);
      if (known !== undefined && known.stateId !== state.id) {
        throw new MapError(`states "${known.stateId}" and "${state.id}" share state FIPS ${sf}`);
      }
      stateFips.set(sf, { stateId: state.id, name: state.name });
      configured.push({ tierId: county.id, fips: county.fips, name: county.name, index });
    }
  }
  if (configured.length === 0) {
    throw new MapError('no configured county has a FIPS code, so there is nothing to draw');
  }

  // ---- context: unconfigured counties that border a configured one ----
  const adjacency = neighbors(counties.geometries as GeometryObject[]);
  const configuredIdx = new Set(configured.map((c) => c.index));
  const contextIdx = new Set<number>();
  for (const c of configured) {
    for (const n of adjacency[c.index] ?? []) if (!configuredIdx.has(n)) contextIdx.add(n);
  }
  const contextSorted = [...contextIdx].sort((a, b) => {
    const fa = String(counties.geometries[a]?.id ?? '');
    const fb = String(counties.geometries[b]?.id ?? '');
    return fa < fb ? -1 : fa > fb ? 1 : 0;
  });

  const countyFeature = (i: number): Feature<Geometry, { name?: string }> =>
    feature(topology, counties.geometries[i] as NamedGeometry) as Feature<
      Geometry,
      { name?: string }
    >;
  const configuredFeatures = configured.map((c) => countyFeature(c.index));
  const fitTarget: FeatureCollection = { type: 'FeatureCollection', features: configuredFeatures };

  // ---- projection fitted to the configured counties ----
  // Conic equal-area with standard parallels around the region keeps county areas comparable.
  const [[west, south], [east, north]] = geoBoundsOf(fitTarget);
  const projection = geoConicEqualArea()
    .parallels([south + (north - south) / 6, north - (north - south) / 6])
    .rotate([-(west + east) / 2, 0])
    .center([0, (south + north) / 2]);
  const inner = MAP_WIDTH - 2 * MAP_PADDING;
  projection.fitWidth(inner, fitTarget);
  const [[x0, y0], [x1, y1]] = geoPath(projection).bounds(fitTarget);
  const height = Math.ceil((inner * (y1 - y0)) / Math.max(x1 - x0, 1e-9)) + 2 * MAP_PADDING;
  projection
    .fitExtent(
      [
        [MAP_PADDING, MAP_PADDING],
        [MAP_WIDTH - MAP_PADDING, height - MAP_PADDING],
      ],
      fitTarget,
    )
    // Clipped just outside the viewBox, so the cut edges of the state outlines and context
    // counties fall outside the visible area instead of drawing a frame along it.
    .clipExtent([
      [-CLIP_MARGIN, -CLIP_MARGIN],
      [MAP_WIDTH + CLIP_MARGIN, height + CLIP_MARGIN],
    ]);
  const path = geoPath(projection).digits(MAP_DIGITS);
  const draw = (obj: GeoPermissibleObjects): string => path(obj) ?? '';

  const countyShapes: MapCountyShape[] = configured.map((c, i) => {
    const f = configuredFeatures[i]!;
    const [lx, ly] = path.centroid(f);
    return {
      tierId: c.tierId,
      fips: c.fips,
      name: c.name,
      d: draw(f),
      labelX: round1(lx),
      labelY: round1(ly),
    };
  });

  const context: MapContextShape[] = [];
  for (const i of contextSorted) {
    const f = countyFeature(i);
    const d = draw(f);
    if (d === '') continue; // entirely outside the viewBox
    context.push({ fips: String(counties.geometries[i]?.id), name: f.properties?.name ?? '', d });
  }

  const stateShapes: MapStateShape[] = [...stateFips.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([fips, s]) => ({
      fips,
      stateId: s.stateId,
      name: s.name,
      d: draw(feature(topology, stateById.get(fips) as NamedGeometry) as Feature),
    }));
  // Order the states as the config does (the legend and tests read them in config order).
  const stateOrder = cfg.states.map((s) => s.id);
  stateShapes.sort((a, b) => stateOrder.indexOf(a.stateId) - stateOrder.indexOf(b.stateId));

  return {
    viewBox: { width: MAP_WIDTH, height },
    counties: countyShapes,
    context,
    states: stateShapes,
  };
}

/** Lon/lat bounds without d3's antimeridian handling (the region is far from it). */
function geoBoundsOf(fc: FeatureCollection): [[number, number], [number, number]] {
  let west = Infinity;
  let south = Infinity;
  let east = -Infinity;
  let north = -Infinity;
  const visit = (coords: unknown): void => {
    if (Array.isArray(coords) && typeof coords[0] === 'number' && typeof coords[1] === 'number') {
      const [lon, lat] = coords as [number, number];
      west = Math.min(west, lon);
      east = Math.max(east, lon);
      south = Math.min(south, lat);
      north = Math.max(north, lat);
      return;
    }
    if (Array.isArray(coords)) for (const c of coords) visit(c);
  };
  for (const f of fc.features) {
    if (f.geometry.type !== 'GeometryCollection') visit(f.geometry.coordinates);
  }
  return [
    [west, south],
    [east, north],
  ];
}

/** The committed TypeScript module (web/src/map/counties.generated.ts). */
export function renderModule(data: MapData): string {
  const lines: string[] = [
    '// GENERATED by `npm run map:generate` (tools/map) from us-atlas@3.0.1 counties-10m.json',
    '// (US Census Bureau cartographic boundaries, public domain). Do not edit by hand.',
    `export const MAP_SOURCE = ${JSON.stringify(MAP_SOURCE)};`,
    'export const MAP_VIEWBOX: { readonly width: number; readonly height: number } = ' +
      `{ width: ${data.viewBox.width}, height: ${data.viewBox.height} };`,
    'export interface MapCountyShape { readonly tierId: string; readonly fips: string; ' +
      'readonly name: string; readonly d: string; readonly labelX: number; readonly labelY: number }',
    'export interface MapContextShape { readonly fips: string; readonly name: string; ' +
      'readonly d: string }',
    'export interface MapStateShape { readonly fips: string; readonly stateId: string; ' +
      'readonly name: string; readonly d: string }',
    '// Configured counties, config order.',
    'export const MAP_COUNTIES: readonly MapCountyShape[] = [',
    ...data.counties.map((c) => `  ${JSON.stringify(c)},`),
    '];',
    '// Unconfigured neighbouring counties, drawn grey for context.',
    'export const MAP_CONTEXT: readonly MapContextShape[] = [',
    ...data.context.map((c) => `  ${JSON.stringify(c)},`),
    '];',
    '// Outlines of the configured states, config order.',
    'export const MAP_STATES: readonly MapStateShape[] = [',
    ...data.states.map((s) => `  ${JSON.stringify(s)},`),
    '];',
    '',
  ];
  return lines.join('\n');
}
