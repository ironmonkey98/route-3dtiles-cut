/**
 * geo —— WGS84 / ECEF 基础换算(供 bounding_volume_resolver 与 route_corridor 共用)。
 *
 * WGS84 椭球:a = 6378137 m,f = 1/298.257223563。
 */

export const WGS84_A = 6378137.0;
export const WGS84_F = 1 / 298.257223563;
const WGS84_B = WGS84_A * (1 - WGS84_F);
const WGS84_E2 = WGS84_F * (2 - WGS84_F);

/** ECEF (x, y, z, 米) → (lat 度, lon 度, height 米)。 */
export function ecefToGeodetic(
  x: number,
  y: number,
  z: number,
): { lat: number; lon: number; height: number } {
  const p = Math.hypot(x, y);
  const lon = Math.atan2(y, x);
  // 极点:p≈0,纬度直接取 ±90°,避免 cos(lat)→0。
  if (p < 1e-9) {
    return {
      lat: z >= 0 ? 90 : -90,
      lon: 0,
      height: Math.abs(z) - WGS84_B,
    };
  }
  // Bowring 迭代:lat_{k+1} = atan2(z + e'^2·N(lat_k)·sin(lat_k), p)。
  // 初值用 atan2(z, p·(1−e²))。收敛后 height = p/cos(lat) − N(lat)。
  let lat = Math.atan2(z, p * (1 - WGS84_E2));
  let N = 0;
  for (let i = 0; i < 12; i++) {
    const sinLat = Math.sin(lat);
    N = WGS84_A / Math.sqrt(1 - WGS84_E2 * sinLat * sinLat);
    const latNew = Math.atan2(z + WGS84_E2 * N * sinLat, p);
    if (Math.abs(latNew - lat) < 1e-14) {
      lat = latNew;
      break;
    }
    lat = latNew;
  }
  const h = p / Math.cos(lat) - N;
  return { lat: (lat * 180) / Math.PI, lon: (lon * 180) / Math.PI, height: h };
}

/** (lat 度, lon 度) → ECEF (x, y, z, 米, 海面上 h=0)。 */
export function geodeticToEcef(latDeg: number, lonDeg: number): [number, number, number] {
  const lat = (latDeg * Math.PI) / 180;
  const lon = (lonDeg * Math.PI) / 180;
  const N = WGS84_A / Math.sqrt(1 - WGS84_E2 * Math.sin(lat) ** 2);
  return [N * Math.cos(lat) * Math.cos(lon), N * Math.cos(lat) * Math.sin(lon), (N * (1 - WGS84_E2)) * Math.sin(lat)];
}

/** 球面大圆距离(米),Haversine。 */
export function haversineMeters(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
): number {
  const R = 6371008.8;
  const p1 = (lat1 * Math.PI) / 180;
  const p2 = (lat2 * Math.PI) / 180;
  const dp = ((lat2 - lat1) * Math.PI) / 180;
  const dl = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}
