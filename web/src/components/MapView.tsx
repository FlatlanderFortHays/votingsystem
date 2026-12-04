// The county map (DESIGN 15): an inline SVG of the configured counties (coloured by a pluggable
// MapColouring), their grey neighbours and the state outlines, from the generated module. No
// external requests; colours come from CSS classes only (the site's CSP allows no inline styles).
// Every configured county is focusable with an aria-label; Enter, Space or a click selects it. A
// data table with the same numbers is the accessible alternative, and lists counties that have no
// shape (the test fixture's fictional ones). Phase 5b: counties flagged for cheating get a red
// dashed outline over a halo, drawn above the fills; the legend explains it and each flagged
// county's text and table row say why (never the outline alone).
import { useId, useMemo, useState, type KeyboardEvent } from 'react';
import { useApp } from '../app-context.js';
import {
  countyAriaLabel,
  FLAG_LEGEND_TEXT,
  groupRowsByState,
  mapCountyRows,
  type MapColouring,
  type MapCountyRow,
} from '../lib/map.js';
import {
  MAP_CONTEXT,
  MAP_COUNTIES,
  MAP_STATES,
  MAP_VIEWBOX,
  type MapCountyShape,
} from '../map/counties.generated.js';

export function MapView({
  colouring,
  caption,
  onSelect,
}: {
  colouring: MapColouring;
  caption: string; // the map's title for screen readers and the table caption
  onSelect?: (countyId: string) => void;
}) {
  const { cfg } = useApp();
  const id = useId();
  const rows = useMemo(() => mapCountyRows<MapCountyShape>(cfg, MAP_COUNTIES), [cfg]);
  const drawn = rows.filter(
    (r): r is MapCountyRow<MapCountyShape> & { shape: MapCountyShape } => r.shape !== null,
  );
  const [selected, setSelected] = useState<string | null>(null);
  const selectedRow = rows.find((r) => r.countyId === selected) ?? null;

  const select = (countyId: string) => {
    setSelected(countyId);
    onSelect?.(countyId);
  };
  const onKey = (e: KeyboardEvent<SVGGElement>, countyId: string) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      select(countyId);
    }
  };

  return (
    <figure className="map" aria-labelledby={`${id}-cap`}>
      <figcaption id={`${id}-cap`} className="map-caption">
        {caption}
      </figcaption>
      {drawn.length > 0 && (
        <svg
          className="map-svg"
          viewBox={`0 0 ${MAP_VIEWBOX.width} ${MAP_VIEWBOX.height}`}
          role="group"
          aria-label={`${caption}: county map`}
        >
          <g aria-hidden="true">
            {MAP_STATES.map((s) => (
              <path key={`bg-${s.fips}`} className="map-state-fill" d={s.d} />
            ))}
            {MAP_CONTEXT.map((c) => (
              <path key={c.fips} className="map-context" d={c.d} />
            ))}
            {/* Under the fills: only its outer half shows, as an edge around the configured
                area that stands out from the neighbours and the background in either theme. */}
            {drawn.map((r) => (
              <path key={`edge-${r.countyId}`} className="map-county-edge" d={r.shape.d} />
            ))}
          </g>
          {drawn.map((r) => {
            const cell = colouring.cell(r.countyId);
            const label = countyAriaLabel(r, cell);
            return (
              <g
                key={r.countyId}
                className={`map-county${selected === r.countyId ? ' map-county-selected' : ''}`}
                tabIndex={0}
                role="button"
                aria-label={label}
                aria-pressed={selected === r.countyId}
                onClick={() => select(r.countyId)}
                onKeyDown={(e) => onKey(e, r.countyId)}
              >
                <title>{label}</title>
                <path className={`map-fill map-fill-${cell.key}`} d={r.shape.d} />
              </g>
            );
          })}
          {colouring.flagged !== undefined && colouring.flagged.size > 0 && (
            <g aria-hidden="true" className="map-flags">
              {drawn
                .filter((r) => colouring.flagged?.has(r.countyId) === true)
                .map((r) => (
                  <g key={`flag-${r.countyId}`}>
                    <path className="map-flag-halo" d={r.shape.d} />
                    <path className="map-flag-line" d={r.shape.d} />
                  </g>
                ))}
            </g>
          )}
          <g aria-hidden="true" className="map-overlay">
            {MAP_STATES.map((s) => (
              <path key={`line-${s.fips}`} className="map-state-line" d={s.d} />
            ))}
            {drawn.map((r) => (
              <text
                key={`label-${r.countyId}`}
                className="map-label"
                x={r.shape.labelX}
                y={r.shape.labelY}
                textAnchor="middle"
                dominantBaseline="middle"
              >
                {r.name.replace(/ County$/, '')}
              </text>
            ))}
          </g>
        </svg>
      )}
      <MapLegend colouring={colouring} />
      <p className="map-selected" aria-live="polite">
        {selectedRow === null
          ? drawn.length > 0
            ? 'Select a county on the map to see its numbers.'
            : ''
          : `${countyAriaLabel(selectedRow, colouring.cell(selectedRow.countyId))}` +
            colouring.columns
              .map((c) => ` · ${c.header}: ${c.value(selectedRow.countyId)}`)
              .join('')}
      </p>
      <details className="map-table" open={drawn.length === 0}>
        <summary>Show the numbers as a table</summary>
        <MapTable rows={rows} colouring={colouring} caption={caption} />
      </details>
    </figure>
  );
}

function MapLegend({ colouring }: { colouring: MapColouring }) {
  return (
    <div className="map-legend">
      <span className="map-legend-title">{colouring.title}:</span>
      <ul>
        {colouring.legend.map((l) => (
          <li key={l.key}>
            <svg className="map-swatch" viewBox="0 0 16 16" aria-hidden="true">
              <rect className={`map-fill map-fill-${l.key}`} width="16" height="16" rx="3" />
            </svg>
            {l.label}
          </li>
        ))}
        {colouring.flagged !== undefined && colouring.flagged.size > 0 && (
          <li key="flagged">
            <svg className="map-swatch map-swatch-flag" viewBox="0 0 16 16" aria-hidden="true">
              <rect x="1.5" y="1.5" width="13" height="13" rx="2" />
            </svg>
            {FLAG_LEGEND_TEXT}
          </li>
        )}
      </ul>
    </div>
  );
}

function MapTable({
  rows,
  colouring,
  caption,
}: {
  rows: readonly MapCountyRow[];
  colouring: MapColouring;
  caption: string;
}) {
  const { cfg } = useApp();
  const groups = groupRowsByState(cfg, rows);
  const span = 2 + colouring.columns.length;
  return (
    <div className="table-wrap">
      <table className="data-table">
        <caption className="visually-hidden">{caption}</caption>
        <thead>
          <tr>
            <th scope="col">County</th>
            <th scope="col">{colouring.title}</th>
            {colouring.columns.map((c) => (
              <th key={c.header} scope="col">
                {c.header}
              </th>
            ))}
          </tr>
        </thead>
        {groups.map((g) => (
          <tbody key={g.stateId}>
            <tr className="group-row">
              <th scope="colgroup" colSpan={span}>
                {g.stateName}
              </th>
            </tr>
            {g.rows.map((r) => {
              const cell = colouring.cell(r.countyId);
              return (
                <tr key={r.countyId}>
                  <th scope="row">{r.name}</th>
                  <td>
                    <svg className="map-swatch" viewBox="0 0 16 16" aria-hidden="true">
                      <rect
                        className={`map-fill map-fill-${cell.key}`}
                        width="16"
                        height="16"
                        rx="3"
                      />
                    </svg>{' '}
                    {cell.text}
                  </td>
                  {colouring.columns.map((c) => (
                    <td key={c.header}>{c.value(r.countyId)}</td>
                  ))}
                </tr>
              );
            })}
          </tbody>
        ))}
      </table>
    </div>
  );
}
