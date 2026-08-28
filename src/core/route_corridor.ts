/**
 * route_corridor —— 把 WGS84 航线缓冲为保守的 2D 走廊(供 tile_selector 相交过滤)。
 *
 * 正确性约束(来自 spec / CLAUDE.md):
 * - 航线是 WGS84 经纬度,但**米级 Buffer 不能在经纬度角度上直接算**
 *   (1° 经度的米数随纬度变化)。局部任务转 **Local ENU**(切平面米制):
 *     `WGS84 Route → Local ENU → Buffer(米) → Spatial Intersection`。
 * - **Safety Margin**:实际筛选半径 `effective = bufferMeters * safetyMargin`
 *   (默认 margin=1.3),即业务 100m 实际按 130m 缓冲,宁多勿漏。
 * - **保守原则**:相交判定取「航线折线到 footprint 矩形距离 ≤ effective」。
 *   这是精确的最近距离判定(含端点入矩形 / 穿矩形 / 各角点),不会漏选。
 *
 * 高度**不参与**走廊判定(避免建筑立面 / 桥梁 / 高架被误删)。
 *
 * ENU 投影是局部切平面的等矩形度量近似:
 *   east  = (lon - lon0) * mPerDegLon      (mPerDegLon = 111132·cos(lat0))
 *   north = (lat - lat0) * mPerDegLat      (mPerDegLat = 111132)
 * 数公里范围内米级精度足够,与 spec 的"局部任务转 Local ENU"一致。
 */

import type { LonLat, RoutePoint } from './types';
import type { LonLatBox } from './bounding_volume_resolver';

/** 1° 纬度 ≈ 111132 米(与 cut_unit_builder 的换算一致)。 */
const M_PER_DEG_LAT = 111132;

/** 局部 ENU 切平面投影参数(相对某原点)。 */
export interface EnuTransform {
  lon0: number;
  lat0: number;
  /** 1° 经度在 lat0 处对应米数。 */
  mPerDegLon: number;
  /** 1° 纬度对应米数(常量)。 */
  mPerDegLat: number;
}

/** 一条已缓冲的航线走廊。 */
export interface RouteCorridor {
  /** 原始航线点(WGS84,忽略高度做 2D 走廊)。 */
  route: LonLat[];
  /** 业务 Buffer(米)。 */
  bufferMeters: number;
  /** Safety Margin 系数。 */
  safetyMargin: number;
  /** 实际筛选半径 = bufferMeters * safetyMargin(米)。 */
  effectiveBufferMeters: number;
  /** 局部 ENU 投影参数。 */
  transform: EnuTransform;
  /** 走廊外轮廓(十进制度,供前端绘制;含端头圆弧)。 */
  outline: LonLat[];
}

/** 构造 ENU 投影(原点是给定经纬度)。 */
export function makeEnuTransform(origin: LonLat): EnuTransform {
  return {
    lon0: origin.lon,
    lat0: origin.lat,
    mPerDegLon: M_PER_DEG_LAT * Math.cos((origin.lat * Math.PI) / 180),
    mPerDegLat: M_PER_DEG_LAT,
  };
}

/** (lon, lat) → 相对原点的 ENU (east, north) 米。 */
export function toEnu(t: EnuTransform, lon: number, lat: number): [number, number] {
  return [(lon - t.lon0) * t.mPerDegLon, (lat - t.lat0) * t.mPerDegLat];
}

/** ENU (east, north) 米 → (lon, lat)。 */
export function fromEnu(t: EnuTransform, east: number, north: number): LonLat {
  return { lon: t.lon0 + east / t.mPerDegLon, lat: t.lat0 + north / t.mPerDegLat };
}

/** 点 (x,y) 到线段 (ax,ay)-(bx,by) 的最近距离(米)。 */
function pointToSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax;
  const dy = by - ay;
  const l2 = dx * dx + dy * dy;
  let t = l2 === 0 ? 0 : ((px - ax) * dx + (py - ay) * dy) / l2;
  t = Math.max(0, Math.min(1, t));
  const cx = ax + t * dx;
  const cy = ay + t * dy;
  return Math.hypot(px - cx, py - cy);
}

/** ENU 平面轴对齐矩形(米)。 */
interface Rect2D {
  minE: number;
  maxE: number;
  minN: number;
  maxN: number;
}

function pointToRect(x: number, y: number, r: Rect2D): number {
  const dx = Math.max(r.minE - x, 0, x - r.maxE);
  const dy = Math.max(r.minN - y, 0, y - r.maxN);
  return Math.hypot(dx, dy);
}

function pointInRect(x: number, y: number, r: Rect2D): boolean {
  return x >= r.minE && x <= r.maxE && y >= r.minN && y <= r.maxN;
}

/** 线段 (p1)-(p2) 与 (a)-(b) 是否相交(含共线端点)。 */
function segmentsIntersect(
  ax: number, ay: number, bx: number, by: number,
  cx: number, cy: number, dx: number, dy: number,
): boolean {
  const cross = (ox: number, oy: number, px: number, py: number, qx: number, qy: number) =>
    (px - ox) * (qy - oy) - (py - oy) * (qx - ox);
  const d1 = cross(cx, cy, dx, dy, ax, ay);
  const d2 = cross(cx, cy, dx, dy, bx, by);
  const d3 = cross(ax, ay, bx, by, cx, cy);
  const d4 = cross(ax, ay, bx, by, dx, dy);
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
}

/** 航线折线(一段)到 footprint 矩形的最近距离(米)。穿入 / 触及 = 0。 */
function segmentToRect(
  ax: number, ay: number, bx: number, by: number, r: Rect2D,
): number {
  if (pointInRect(ax, ay, r) || pointInRect(bx, by, r)) return 0;
  const corners: Array<[number, number]> = [
    [r.minE, r.minN], [r.maxE, r.minN], [r.maxE, r.maxN], [r.minE, r.maxN],
  ];
  const edges: Array<[number, number, number, number]> = [
    [r.minE, r.minN, r.maxE, r.minN],
    [r.maxE, r.minN, r.maxE, r.maxN],
    [r.maxE, r.maxN, r.minE, r.maxN],
    [r.minE, r.maxN, r.minE, r.minN],
  ];
  // 与任一矩形边相交 → 0
  for (const [x1, y1, x2, y2] of edges) {
    if (segmentsIntersect(ax, ay, bx, by, x1, y1, x2, y2)) return 0;
  }
  // 否则:最近距离 = min(两端点到矩形, 四角点到线段)。
  let best = Math.min(pointToRect(ax, ay, r), pointToRect(bx, by, r));
  for (const [cx, cy] of corners) best = Math.min(best, pointToSegment(cx, cy, ax, ay, bx, by));
  return best;
}

/**
 * 构造走廊。
 * @param route WGS84 航线点 `[lon, lat, alt][]`。
 * @param bufferMeters 业务 Buffer(米)。
 * @param safetyMargin Safety Margin 系数,默认 1.3。
 */
export function buildCorridor(
  route: RoutePoint[],
  bufferMeters: number,
  safetyMargin = 1.3,
): RouteCorridor {
  if (route.length === 0) {
    throw new Error('buildCorridor: 航线为空');
  }
  const pts = route.map(([lon, lat]) => ({ lon, lat }));
  const meanLon = pts.reduce((s, p) => s + p.lon, 0) / pts.length;
  const meanLat = pts.reduce((s, p) => s + p.lat, 0) / pts.length;
  const transform = makeEnuTransform({ lon: meanLon, lat: meanLat });
  const effectiveBufferMeters = bufferMeters * safetyMargin;
  const enu = pts.map((p) => toEnu(transform, p.lon, p.lat)); // [e, n]

  // 走廊外轮廓(展示用):沿折线两侧各偏移 effective,端头补半圆弧。
  const outline = buildOutline(enu, effectiveBufferMeters, transform);

  return {
    route: pts,
    bufferMeters,
    safetyMargin,
    effectiveBufferMeters,
    transform,
    outline,
  };
}

/**
 * 判断某 footprint(十进制度经纬度矩形)是否与走廊相交(保守,宁多勿漏)。
 * 判定:存在某段航线到该矩形的 ENU 距离 ≤ effectiveBufferMeters。
 */
export function corridorIntersectsFootprint(c: RouteCorridor, fp: LonLatBox): boolean {
  const [ae0, an0] = toEnu(c.transform, fp.minLon, fp.minLat);
  const [ae1, an1] = toEnu(c.transform, fp.maxLon, fp.minLat);
  const [ae2, an2] = toEnu(c.transform, fp.maxLon, fp.maxLat);
  const [ae3, an3] = toEnu(c.transform, fp.minLon, fp.maxLat);
  const rect: Rect2D = {
    minE: Math.min(ae0, ae1, ae2, ae3),
    maxE: Math.max(ae0, ae1, ae2, ae3),
    minN: Math.min(an0, an1, an2, an3),
    maxN: Math.max(an0, an1, an2, an3),
  };
  const r = c.effectiveBufferMeters;
  const e = c.route;
  for (let i = 0; i + 1 < e.length; i++) {
    const [ax, ay] = toEnu(c.transform, e[i]!.lon, e[i]!.lat);
    const [bx, by] = toEnu(c.transform, e[i + 1]!.lon, e[i + 1]!.lat);
    if (segmentToRect(ax, ay, bx, by, rect) <= r) return true;
  }
  // 单点航线(无段):点到矩形距离。
  if (e.length === 1) {
    const [px, py] = toEnu(c.transform, e[0]!.lon, e[0]!.lat);
    if (pointToRect(px, py, rect) <= r) return true;
  }
  return false;
}

/** 走廊外轮廓的整体经纬度包围盒(供 spatial_index 粗筛窗口)。 */
export function corridorBBox(c: RouteCorridor): LonLatBox {
  const pts = c.outline.length > 0 ? c.outline : c.route;
  let minLon = Infinity;
  let minLat = Infinity;
  let maxLon = -Infinity;
  let maxLat = -Infinity;
  for (const p of pts) {
    if (p.lon < minLon) minLon = p.lon;
    if (p.lon > maxLon) maxLon = p.lon;
    if (p.lat < minLat) minLat = p.lat;
    if (p.lat > maxLat) maxLat = p.lat;
  }
  return { minLon, minLat, maxLon, maxLat };
}

/** 生成走廊外轮廓(十进制度):左侧偏移点正序 + 端头弧 + 右侧偏移点逆序 + 端头弧。 */
function buildOutline(enu: Array<[number, number]>, r: number, t: EnuTransform): LonLat[] {
  const n = enu.length;
  if (n === 1) {
    const [e, nort] = enu[0]!;
    const pts: LonLat[] = [];
    for (let k = 0; k <= 12; k++) {
      const a = (k / 12) * Math.PI * 2;
      pts.push(fromEnu(t, e + r * Math.cos(a), nort + r * Math.sin(a)));
    }
    return pts;
  }
  const left: [number, number][] = [];
  const right: [number, number][] = [];
  for (let i = 0; i < n; i++) {
    const prev = enu[Math.max(0, i - 1)]!;
    const next = enu[Math.min(n - 1, i + 1)]!;
    const [ex, en] = enu[i]!;
    let dx = next[0] - prev[0];
    let dy = next[1] - prev[1];
    const len = Math.hypot(dx, dy) || 1;
    dx /= len;
    dy /= len;
    // 法向(左)
    const nx = -dy;
    const ny = dx;
    left.push([ex + nx * r, en + ny * r]);
    right.push([ex - nx * r, en - ny * r]);
  }
  const pts: LonLat[] = [];
  // 左侧正序
  for (const [e, nort] of left) pts.push(fromEnu(t, e, nort));
  // 端头弧:从左侧末点绕到右侧末点(经末端点外侧)
  const lastC = enu[n - 1]!;
  const lastL = left[n - 1]!;
  const lastR = right[n - 1]!;
  pts.push(...arcBetween(t, lastL, lastC, lastR, r));
  // 右侧逆序
  for (let i = right.length - 1; i >= 0; i--) pts.push(fromEnu(t, right[i]![0], right[i]![1]));
  // 端头弧:从右侧首点绕到左侧首点(经首端点外侧)
  const firstC = enu[0]!;
  const firstL = left[0]!;
  const firstR = right[0]!;
  pts.push(...arcBetween(t, firstR, firstC, firstL, r));
  return pts;
}

/** 以 center 为圆心、半径 r,从 from 到 to 的圆弧(约 8 段)。 */
function arcBetween(t: EnuTransform, from: [number, number], center: [number, number], to: [number, number], r: number): LonLat[] {
  const a0 = Math.atan2(from[1] - center[1], from[0] - center[0]);
  const a1 = Math.atan2(to[1] - center[1], to[0] - center[0]);
  let d = a1 - a0;
  // 取短弧(±π 以内)
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  const out: LonLat[] = [];
  const STEPS = 8;
  for (let k = 1; k < STEPS; k++) {
    const a = a0 + (d * k) / STEPS;
    out.push(fromEnu(t, center[0] + r * Math.cos(a), center[1] + r * Math.sin(a)));
  }
  return out;
}
