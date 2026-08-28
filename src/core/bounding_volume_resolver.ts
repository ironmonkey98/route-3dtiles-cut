/**
 * bounding_volume_resolver —— 计算节点在**世界坐标系**下的保守 2D 范围。
 *
 * 关键正确性约束(来自 spec):
 * - `region`: 地理范围,值本身是 WGS84 经纬度/高度(弧度),**不施加局部 OBB transform**,
 *   直接读经纬度边界。
 * - `box`: 解析 OBB(中心 + 3 半轴向量),取 8 个角点施加累计世界变换后转经纬度取包围。
 * - `sphere`: 中心施加世界变换;存在缩放时半径按最大缩放因子**保守放大**。
 *
 * 输出为 WGS84 十进制度经纬度包围盒,是真实范围的**超集**(保守),用于空间索引粗筛。
 */

import type { BoundingVolume, Mat4 } from './types';
import { applyToPoint } from './transform_resolver';
import { ecefToGeodetic } from './geo';

/** 世界坐标下的保守 2D 经纬度范围(十进制度)。 */
export interface LonLatBox {
  minLon: number;
  minLat: number;
  maxLon: number;
  maxLat: number;
}

const RAD2DEG = 180 / Math.PI;

/** 矩阵 3×3 线性部分的三个基向量列的最大模 = 最大拉伸因子(保守上界)。 */
function maxScaleFactor(M: Mat4): number {
  const c0 = Math.hypot(M[0], M[1], M[2]);
  const c1 = Math.hypot(M[4], M[5], M[6]);
  const c2 = Math.hypot(M[8], M[9], M[10]);
  return Math.max(c0, c1, c2);
}

function track(box: LonLatBox, lat: number, lon: number): void {
  if (lon < box.minLon) box.minLon = lon;
  if (lon > box.maxLon) box.maxLon = lon;
  if (lat < box.minLat) box.minLat = lat;
  if (lat > box.maxLat) box.maxLat = lat;
}

/**
 * 计算某 boundingVolume 在给定世界变换下的保守 2D 经纬度范围。
 * @param bv 节点 boundingVolume
 * @param world 节点相对数据集全局坐标系的累计世界变换
 */
export function resolveFootprint(bv: BoundingVolume, world: Mat4): LonLatBox {
  const box: LonLatBox = {
    minLon: Infinity,
    minLat: Infinity,
    maxLon: -Infinity,
    maxLat: -Infinity,
  };

  if (bv.type === 'region') {
    // region 本身即 WGS84(弧度),不施加 transform。
    const [w, s, e, n] = bv.region;
    box.minLon = w * RAD2DEG;
    box.minLat = s * RAD2DEG;
    box.maxLon = e * RAD2DEG;
    box.maxLat = n * RAD2DEG;
    return box;
  }

  if (bv.type === 'box') {
    const b = bv.box;
    const cx = b[0], cy = b[1], cz = b[2];
    const ax = b[3], ay = b[4], az = b[5];
    const bx = b[6], by = b[7], bz = b[8];
    const cx2 = b[9], cy2 = b[10], cz2 = b[11];
    for (const sx of [-1, 1]) {
      for (const sy of [-1, 1]) {
        for (const sz of [-1, 1]) {
          const localX = cx + sx * ax + sy * bx + sz * cx2;
          const localY = cy + sx * ay + sy * by + sz * cy2;
          const localZ = cz + sx * az + sy * bz + sz * cz2;
          const [wx, wy, wz] = applyToPoint(world, [localX, localY, localZ]);
          const { lat, lon } = ecefToGeodetic(wx, wy, wz);
          track(box, lat, lon);
        }
      }
    }
    return box;
  }

  // sphere
  const [cx, cy, cz, radius] = bv.sphere;
  const [wx, wy, wz] = applyToPoint(world, [cx, cy, cz]);
  const { lat, lon } = ecefToGeodetic(wx, wy, wz);
  track(box, lat, lon);
  const r = radius * maxScaleFactor(world);
  // 沿 ECEF x/y/z 三个轴向各偏移 ±r,转经纬度取包围(保守)。
  const offsets: Array<[number, number, number]> = [
    [r, 0, 0], [-r, 0, 0],
    [0, r, 0], [0, -r, 0],
    [0, 0, r], [0, 0, -r],
  ];
  for (const [dx, dy, dz] of offsets) {
    const { lat: la, lon: lo } = ecefToGeodetic(wx + dx, wy + dy, wz + dz);
    track(box, la, lo);
  }
  return box;
}

/**
 * 计算某 boundingVolume 在给定世界变换下的**保守高程范围** [minHeight, maxHeight]
 * (WGS84 椭球高,米)。供 route tileset 生成合成 region BV 使用。
 * - `region`: 高度即椭球高,不施加 transform(与 resolveFootprint 一致)。
 * - `box`: 8 个角点施加世界变换后转经纬度,取 height 极值。
 * - `sphere`: 中心高度 ± 半径×最大缩放因子(任意点高度差 ≤ 到中心的欧氏距离,保守)。
 */
export function resolveWorldHeightRange(bv: BoundingVolume, world: Mat4): [number, number] {
  if (bv.type === 'region') {
    return [bv.region[4], bv.region[5]];
  }

  let min = Infinity;
  let max = -Infinity;
  const track = (h: number): void => {
    if (h < min) min = h;
    if (h > max) max = h;
  };

  if (bv.type === 'box') {
    const b = bv.box;
    const cx = b[0], cy = b[1], cz = b[2];
    const ax = b[3], ay = b[4], az = b[5];
    const bx = b[6], by = b[7], bz = b[8];
    const dx = b[9], dy = b[10], dz = b[11];
    for (const sx of [-1, 1]) {
      for (const sy of [-1, 1]) {
        for (const sz of [-1, 1]) {
          const localX = cx + sx * ax + sy * bx + sz * dx;
          const localY = cy + sx * ay + sy * by + sz * dy;
          const localZ = cz + sx * az + sy * bz + sz * dz;
          const [wx, wy, wz] = applyToPoint(world, [localX, localY, localZ]);
          track(ecefToGeodetic(wx, wy, wz).height);
        }
      }
    }
    return [min, max];
  }

  // sphere:任意点到中心距离 ≤ r → 高度差 ≤ r(保守)。
  const [cx, cy, cz, radius] = bv.sphere;
  const [wx, wy, wz] = applyToPoint(world, [cx, cy, cz]);
  const h = ecefToGeodetic(wx, wy, wz).height;
  const r = radius * maxScaleFactor(world);
  return [h - r, h + r];
}
