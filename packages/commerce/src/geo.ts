import type { City } from '@twiggy/shared';

/**
 * ETA model (deterministic, documented; no live traffic or GPS)
 * -------------------------------------------------------------
 * ETA = preparation minutes + travel minutes.
 * travel minutes = ceil(haversine km x ROAD_DISTANCE_FACTOR / AVERAGE_SPEED_KMPH x 60)
 * - Haversine distance between restaurant coordinates (dataset) and the
 *   delivery point (the user's default saved address, or the city reference
 *   point below when they have none, e.g. evaluation users).
 * - ROAD_DISTANCE_FACTOR converts straight-line to approximate road distance.
 */
export const TRAVEL_MODEL = {
  averageSpeedKmph: 20,
  roadDistanceFactor: 1.3,
} as const;

/**
 * Reference delivery point per city (conventional city-centre coordinates),
 * used when a user has no saved address. Each lies inside the bounding box of
 * that city's restaurants in the dataset.
 */
export const CITY_REFERENCE_POINTS: Readonly<
  Record<City, { latitude: number; longitude: number }>
> = {
  Bengaluru: { latitude: 12.9716, longitude: 77.5946 },
  Mumbai: { latitude: 19.076, longitude: 72.8777 },
  Delhi: { latitude: 28.6139, longitude: 77.209 },
  Hyderabad: { latitude: 17.385, longitude: 78.4867 },
  Chennai: { latitude: 13.0827, longitude: 80.2707 },
  Pune: { latitude: 18.5204, longitude: 73.8567 },
};

export interface GeoPoint {
  latitude: number;
  longitude: number;
}

const EARTH_RADIUS_KM = 6371.0088;

export function haversineKm(a: GeoPoint, b: GeoPoint): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.latitude - a.latitude);
  const dLng = toRad(b.longitude - a.longitude);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.latitude)) * Math.cos(toRad(b.latitude)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

export interface EtaEstimate {
  prepMinutes: number;
  travelMinutes: number;
  totalMinutes: number;
  /** Straight-line distance, rounded to 0.01 km (informational). */
  distanceKm: number;
}

export function estimateTravelMinutes(distanceKm: number): number {
  const roadKm = distanceKm * TRAVEL_MODEL.roadDistanceFactor;
  return Math.ceil((roadKm / TRAVEL_MODEL.averageSpeedKmph) * 60);
}

export function estimateEta(prepMinutes: number, from: GeoPoint, to: GeoPoint): EtaEstimate {
  const distanceKm = haversineKm(from, to);
  const travelMinutes = estimateTravelMinutes(distanceKm);
  return {
    prepMinutes,
    travelMinutes,
    totalMinutes: prepMinutes + travelMinutes,
    distanceKm: Math.round(distanceKm * 100) / 100,
  };
}
