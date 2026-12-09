// ParcelMap BC lot lookup (docs/DATA_SOURCES.md §3).
import { METRO_REGIONAL_DISTRICT, PARCEL_BACKUP, PARCEL_BUFFER_M, PARCEL_LAYER, PARCEL_PROPERTIES, WFS_URL } from '../config';
import { localFrame } from '../geo/local';
import { distanceToGeometry, geometryArea, geometryKey, mapGeometry, type AreaGeometry, type Position } from '../geo/polygon';
import { toBcAlbers } from '../geo/proj';
import { getJson, isAbortError } from './http';
import { jsonpViaSandbox } from './jsonp';
import { estimateLot, neighbourPoints } from './lotEstimate';
import { MUNICIPAL_ID_BASE, findMunicipalLots, lotSourceFor } from './municipalLots';
import { backupFeatures } from './parcelBackup';

export interface Parcel {
  id: number;
  /** lon/lat, as returned by the WFS with srsName=EPSG:4326 (verified lon-first). */
  geometry: AreaGeometry;
  parcelClass: string;
  ownerType: string;
  planNumber: string | null;
  municipality: string | null;
  regionalDistrict: string | null;
  areaM2: number;
  whenUpdated: string | null;
  containsPoint: boolean;
  /** Metres from the address point to the lot (0 when inside). */
  distanceM: number;
  /** How many identical polygons were folded into this one (strata stack one per unit). */
  duplicates: number;
  /** Where the outline came from when it isn't live ParcelMap BC: our copy of it, a municipality's lot map, or our estimate. */
  origin?: 'backup' | 'municipal' | 'estimate';
  /** The municipal lot map's publisher, for the notice. */
  sourceName?: string;
  /** When our copy of ParcelMap BC was taken ("2026-12-09"), for the notice. */
  snapshotDate?: string;
}

export type LookupMethod = 'intersects' | 'buffer' | 'backup' | 'municipal' | 'estimate';

export interface ParcelLookup {
  method: LookupMethod;
  /** Best first. Empty when nothing was found even with the buffer. */
  candidates: Parcel[];
}

export type ParcelNotice = 'approximate-lines' | 'strata' | 'nearest-lot' | 'estimated-lot';

/** Thrown when lots come back but none contains the point: almost certainly an axis-order bug. */
export class ParcelAxisError extends Error {
  constructor() {
    super('Returned parcels do not contain the query point (axis order?)');
    this.name = 'ParcelAxisError';
  }
}

const DEPRIORITISED_CLASSES = new Set(['interest', 'road', 'right of way', 'air space']);
const CONTAINS_TOLERANCE_M = 0.5;
/** An exact address point this close to a lot is on its edge: that lot is the address's, not a neighbour's. */
const ON_EDGE_M = 2;
/** Our copy's stand-in for the WFS's INTERSECTS: the point is in the lot or on its line. */
const INTERSECTS_M = 0.01;
/** The estimated outline's id, clear of ParcelMap BC's and the municipal ones. */
export const ESTIMATE_LOT_ID = MUNICIPAL_ID_BASE - 1;

function wfsUrl(cqlFilter: string, count: number, format: 'json' | { callback: string }): string {
  const u = new URL(WFS_URL);
  const params: Record<string, string> = {
    service: 'WFS',
    version: '2.0.0',
    request: 'GetFeature',
    typeNames: PARCEL_LAYER,
    srsName: 'EPSG:4326',
    count: String(count),
    propertyName: PARCEL_PROPERTIES.join(','),
    CQL_FILTER: cqlFilter,
    outputFormat: format === 'json' ? 'application/json' : 'text/javascript',
  };
  if (format !== 'json') params.format_options = `callback:${format.callback}`;
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  return u.toString();
}

/** CQL wants POINT(lon lat); a flipped point silently returns nothing. */
export function intersectsFilter([lon, lat]: Position): string {
  return `INTERSECTS(SHAPE,SRID=4326;POINT(${lon} ${lat}))`;
}

/** DWITHIN in the layer's native EPSG:3005, where the distance really is metres. */
export function bufferFilter(lonLat: Position, metres = PARCEL_BUFFER_M): string {
  const [x, y] = toBcAlbers(lonLat);
  return `DWITHIN(SHAPE,POINT(${x.toFixed(2)} ${y.toFixed(2)}),${metres},meters)`;
}

export const intersectsUrl = (lonLat: Position) => wfsUrl(intersectsFilter(lonLat), 10, 'json');
export const bufferUrl = (lonLat: Position) => wfsUrl(bufferFilter(lonLat), 20, 'json');

export interface RawParcelFeature {
  geometry?: { type?: string; coordinates?: unknown } | null;
  properties?: Record<string, unknown>;
}
export interface RawCollection {
  features?: RawParcelFeature[];
}

/** Plain fetch first; on a CORS/network TypeError, retry once over sandboxed JSONP. */
async function wfsQuery(cqlFilter: string, count: number, signal?: AbortSignal): Promise<RawCollection> {
  try {
    return await getJson<RawCollection>(wfsUrl(cqlFilter, count, 'json'), { signal });
  } catch (e) {
    if (isAbortError(e) || !(e instanceof TypeError)) throw e;
    return jsonpViaSandbox<RawCollection>((callback) => wfsUrl(cqlFilter, count, { callback }), { signal });
  }
}

const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v : null);

function isAreaGeometry(g: RawParcelFeature['geometry']): g is AreaGeometry {
  return !!g && (g.type === 'Polygon' || g.type === 'MultiPolygon') && Array.isArray(g.coordinates);
}

function classRank(p: Parcel): number {
  return DEPRIORITISED_CLASSES.has(p.parcelClass.toLowerCase()) ? 1 : 0;
}

/** Parse, fold identical geometries, measure against the point, and rank best-first. */
export function normaliseParcels(features: RawParcelFeature[], lonLat: Position, method: LookupMethod): Parcel[] {
  const frame = localFrame(lonLat);
  const byKey = new Map<string, Parcel>();
  for (const f of features) {
    if (!isAreaGeometry(f.geometry)) continue;
    const props = f.properties ?? {};
    const local = mapGeometry(f.geometry, frame.toLocal);
    const distanceM = distanceToGeometry([0, 0], local);
    const parcel: Parcel = {
      id: Number(props.PARCEL_FABRIC_POLY_ID ?? 0),
      geometry: f.geometry,
      parcelClass: str(props.PARCEL_CLASS) ?? 'Unknown',
      ownerType: str(props.OWNER_TYPE) ?? 'Unknown',
      planNumber: str(props.PLAN_NUMBER),
      municipality: str(props.MUNICIPALITY),
      regionalDistrict: str(props.REGIONAL_DISTRICT),
      areaM2: typeof props.FEATURE_AREA_SQM === 'number' ? props.FEATURE_AREA_SQM : geometryArea(local),
      whenUpdated: str(props.WHEN_UPDATED),
      containsPoint: distanceM <= CONTAINS_TOLERANCE_M,
      distanceM,
      duplicates: 0,
    };
    const key = geometryKey(f.geometry);
    const existing = byKey.get(key);
    if (!existing) byKey.set(key, parcel);
    else {
      // Keep the most lot-like record (a Subdivision over its Interest twin).
      const keep = classRank(parcel) < classRank(existing) ? parcel : existing;
      keep.duplicates = existing.duplicates + 1;
      byKey.set(key, keep);
    }
  }
  const parcels = [...byKey.values()];
  return parcels.sort((a, b) =>
    method === 'intersects'
      ? Number(b.containsPoint) - Number(a.containsPoint) || classRank(a) - classRank(b) || a.areaM2 - b.areaM2
      : a.distanceM - b.distanceM || classRank(a) - classRank(b) || a.areaM2 - b.areaM2,
  );
}

export async function findParcels(lonLat: Position, { signal }: { signal?: AbortSignal } = {}): Promise<ParcelLookup> {
  const hit = await wfsQuery(intersectsFilter(lonLat), 10, signal);
  const direct = normaliseParcels(hit.features ?? [], lonLat, 'intersects');
  if (direct.length > 0) {
    if (!direct.some((p) => p.containsPoint)) throw new ParcelAxisError();
    return { method: 'intersects', candidates: direct };
  }
  const near = await wfsQuery(bufferFilter(lonLat), 20, signal);
  return { method: 'buffer', candidates: normaliseParcels(near.features ?? [], lonLat, 'buffer') };
}

export interface LotQuery {
  lonLat: Position;
  /** The geocoder's point may not be on the lot (a block or street match). */
  approximate: boolean;
  /** The address's display jurisdiction, which picks the municipal lot map. */
  jurisdiction: string;
}

const isLotLike = (p: Parcel) => classRank(p) === 0;

/** Whether a lookup found the address's lot: any lot for a guessed point, a real lot at (or on the edge of) an exact one. */
const hasLot = (found: ParcelLookup, q: LotQuery) =>
  q.approximate ? found.candidates.length > 0 : found.candidates.some((p) => isLotLike(p) && p.distanceM <= ON_EDGE_M);

/**
 * The lot for an address. Live ParcelMap BC first. Its public layer has gaps and outages, so when it has no lot at
 * the address (or doesn't answer) our copy of it is asked; when that has none either, an exact address point gets
 * the municipality's own lot map, and failing that an outline estimated from the neighbouring addresses. The live
 * layer's nearby lots stay on offer after any of these.
 */
export async function findLot(q: LotQuery, { signal }: { signal?: AbortSignal } = {}): Promise<ParcelLookup> {
  // Fetch the copy's tiles early if the live layer is slow; the later call shares the request.
  const hedge = setTimeout(() => void findBackupParcels(q.lonLat).catch(() => undefined), PARCEL_BACKUP.hedgeMs);
  let live: ParcelLookup | null = null;
  let liveError: unknown;
  try {
    live = await findParcels(q.lonLat, { signal });
  } catch (e) {
    if (isAbortError(e) || e instanceof ParcelAxisError) throw e;
    liveError = e;
  } finally {
    clearTimeout(hedge);
  }
  if (live && hasLot(live, q)) return live;

  let copy: ParcelLookup | null = null;
  try {
    copy = await findBackupParcels(q.lonLat, signal);
  } catch (e) {
    if (isAbortError(e)) throw e;
    if (!live) throw liveError; // neither answered: say ParcelMap BC is down
    console.warn(e);
  }
  const others = live?.candidates ?? [];
  if (copy && hasLot(copy, q)) {
    const ids = new Set(copy.candidates.map((p) => p.id));
    return { method: 'backup', candidates: [...copy.candidates, ...others.filter((p) => !ids.has(p.id))] };
  }
  const fallback = live ?? copy!; // one of them answered
  if (q.approximate) return fallback;
  return municipalOrEstimate(q, fallback.candidates, signal);
}

/** Our copy of ParcelMap BC, asked the live layer's two questions: the lots at the point, else those within 15 m. */
export async function findBackupParcels(lonLat: Position, signal?: AbortSignal): Promise<ParcelLookup> {
  const { features, snapshotDate } = await backupFeatures(lonLat, signal);
  const tag = (p: Parcel): Parcel => ({ ...p, origin: 'backup', ...(snapshotDate ? { snapshotDate } : {}) });
  const at = normaliseParcels(features, lonLat, 'intersects').filter((p) => p.distanceM < INTERSECTS_M);
  if (at.length > 0) return { method: 'intersects', candidates: at.slice(0, 10).map(tag) };
  const near = normaliseParcels(features, lonLat, 'buffer').filter((p) => p.distanceM <= PARCEL_BUFFER_M);
  return { method: 'buffer', candidates: near.slice(0, 20).map(tag) };
}

/** An exact address point with no lot in ParcelMap BC: the municipality's lot map, else an estimated outline. */
async function municipalOrEstimate(q: LotQuery, others: Parcel[], signal?: AbortSignal): Promise<ParcelLookup> {
  const source = lotSourceFor(q.jurisdiction);
  if (source) {
    try {
      const lots = normaliseParcels(await findMunicipalLots(source, q.lonLat, signal), q.lonLat, 'intersects').filter((p) => p.containsPoint);
      if (lots.length > 0) {
        const tagged = lots.map((p): Parcel => ({ ...p, origin: 'municipal', sourceName: source.owner }));
        return { method: 'municipal', candidates: [...tagged, ...others] };
      }
    } catch (e) {
      if (isAbortError(e)) throw e;
      console.warn(e); // the estimate still gives an answer
    }
  }
  let neighbours: Position[] = [];
  try {
    neighbours = await neighbourPoints(q.lonLat, signal);
  } catch (e) {
    if (isAbortError(e)) throw e;
    console.warn(e); // without neighbours the estimate is just the square
  }
  return { method: 'estimate', candidates: [estimatedParcel(q.lonLat, neighbours), ...others] };
}

function estimatedParcel(lonLat: Position, neighbours: Position[]): Parcel {
  const feature = {
    geometry: estimateLot(lonLat, neighbours),
    properties: { PARCEL_FABRIC_POLY_ID: ESTIMATE_LOT_ID, PARCEL_CLASS: 'Estimate', REGIONAL_DISTRICT: METRO_REGIONAL_DISTRICT },
  };
  return { ...normaliseParcels([feature], lonLat, 'intersects')[0]!, origin: 'estimate' };
}

const STRATA_PLAN = /^[A-Z]{2}S\d+$/;

export function isStrata(p: Parcel): boolean {
  return /strata|common property/i.test(p.parcelClass) || (p.planNumber !== null && STRATA_PLAN.test(p.planNumber));
}

export function parcelNotices(p: Parcel, lookup: ParcelLookup, opts: { approximateGeocode: boolean }): ParcelNotice[] {
  if (p.origin === 'estimate') return ['estimated-lot'];
  const notices: ParcelNotice[] = [];
  if (!p.containsPoint && (lookup.method !== 'intersects' || opts.approximateGeocode)) notices.push('nearest-lot');
  if (isStrata(p)) notices.push('strata');
  notices.push('approximate-lines');
  return notices;
}
