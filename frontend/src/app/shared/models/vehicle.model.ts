/** Vehicle brand / model / color lists (GET /api/vehicles). Names are uppercase. */
export interface VehicleListItem {
  id: string;
  name: string;
}

export interface VehicleBrand extends VehicleListItem {
  models: VehicleListItem[];
}

export interface VehicleLists {
  brands: VehicleBrand[];
  colors: VehicleListItem[];
}

export type VehicleListKind = 'brand' | 'model' | 'color';

/** Guests' fallback option: brand OTHER has the single model OTHER; there is also a color OTHER. */
export const VEHICLE_OTHER = 'OTHER';
