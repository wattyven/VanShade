import { describe, expect, it } from 'vitest';
import type { Parcel } from '../src/data/parcels';
import { linesNotice, lotOptionLabel, plainParcelClass } from '../src/ui/lotView';

describe('lot choices in plain words', () => {
  it('names parcel classes the way people do', () => {
    expect(plainParcelClass('Building Strata')).toBe('Strata building');
    expect(plainParcelClass('Subdivision')).toBe('Lot');
    expect(plainParcelClass('Something New')).toBe('Something New');
    expect(plainParcelClass('Estimate')).toBe('Estimated outline');
  });

  it('labels each candidate lot', () => {
    expect(lotOptionLabel({ parcelClass: 'Building Strata', areaM2: 369, containsPoint: true, distanceM: 0 }, 0)).toBe('Best match: strata building, 369 m²');
    expect(lotOptionLabel({ parcelClass: 'Subdivision', areaM2: 389.4, containsPoint: false, distanceM: 6.2 }, 1)).toBe('Lot 2: 389 m², 6 m away');
  });
});

describe('the lot-lines caveat', () => {
  const lot = (over: Partial<Parcel>): Parcel => ({
    id: 1, geometry: { type: 'Polygon', coordinates: [] }, parcelClass: 'Subdivision', ownerType: 'Private', planNumber: null,
    municipality: null, regionalDistrict: null, areaM2: 600, whenUpdated: null, containsPoint: true, distanceM: 0, duplicates: 0,
    ...over,
  });

  it('names where the outline came from', () => {
    expect(linesNotice(lot({}))).toBe("Lot lines come from ParcelMap BC. They're approximate, not a legal survey.");
    expect(linesNotice(lot({ origin: 'municipal', sourceName: 'City of Vancouver' }))).toBe("Lot lines come from the City of Vancouver's map. They're approximate, not a legal survey.");
    expect(linesNotice(lot({ origin: 'backup', snapshotDate: '2026-12-09' }))).toBe(
      "ParcelMap BC didn't have this lot just now, so the lot lines come from our 9 December 2026 copy of it. They're approximate, not a legal survey.",
    );
    expect(linesNotice(lot({ origin: 'backup' }))).toContain('come from our copy of it.');
  });
});
