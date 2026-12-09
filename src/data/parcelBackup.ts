// Our copy of ParcelMap BC's Metro Vancouver lots (docs/DATA_SOURCES.md §3.2), refreshed monthly and published as
// XYZ tiles of gzipped GeoJSON. findLot asks it when the live layer has no lot at an address or doesn't answer.
import { PARCEL_BACKUP } from '../config';
import type { Position } from '../geo/polygon';
import { getGzipJson, getJson, isAbortError } from './http';
import type { RawCollection, RawParcelFeature } from './parcels';

export interface Tile {
  z: number;
  x: number;
  y: number;
}

/** The standard XYZ (Web Mercator) tile containing a point. */
export function tileAt([lon, lat]: Position, z: number): Tile {
  const r = (lat * Math.PI) / 180;
  return {
    z,
    x: Math.floor(((lon + 180) / 360) * 2 ** z),
    y: Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * 2 ** z),
  };
}

export const tileUrl = ({ z, x, y }: Tile) => new URL(`tiles/${z}/${x}/${y}.json.gz`, PARCEL_BACKUP.url).toString();
export const snapshotUrl = () => new URL('snapshot.json', PARCEL_BACKUP.url).toString();

export interface BackupFeatures {
  /** Every lot whose bounding box comes within the tiles' margin (25 m) of the point. */
  features: RawParcelFeature[];
  /** When the copy was taken, "2026-12-09", or null if that couldn't be read. */
  snapshotDate: string | null;
}

/**
 * The two tiles around a point: its zoom 16 tile and its zoom 12 tile (a lot is in one or the other, never both).
 * A missing tile has no lots. Rejects when the copy can't be reached.
 */
export async function backupFeatures(lonLat: Position, signal?: AbortSignal): Promise<BackupFeatures> {
  const tiles = [PARCEL_BACKUP.fineZoom, PARCEL_BACKUP.coarseZoom].map((z) => getGzipJson<RawCollection>(tileUrl(tileAt(lonLat, z)), { signal }));
  const [collections, snapshotDate] = await Promise.all([Promise.all(tiles), snapshotDateOf(signal)]);
  return { features: collections.flatMap((c) => c?.features ?? []), snapshotDate };
}

/** The copy's date matters only for the notice, so a failure to read it is no failure. */
async function snapshotDateOf(signal?: AbortSignal): Promise<string | null> {
  try {
    const s = await getJson<{ downloadedAt?: unknown }>(snapshotUrl(), { signal });
    return typeof s.downloadedAt === 'string' && /^\d{4}-\d{2}-\d{2}/.test(s.downloadedAt) ? s.downloadedAt.slice(0, 10) : null;
  } catch (e) {
    if (isAbortError(e)) throw e;
    return null;
  }
}
