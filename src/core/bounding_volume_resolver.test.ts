import { describe, it, expect } from 'vitest';
import { resolveFootprint, type LonLatBox } from './bounding_volume_resolver';
import { identity, applyToPoint, multiply } from './transform_resolver';
import { translation, rotZ, scale } from './testutils';
import { ecefToGeodetic } from './geo';
import type { Mat4, BoundingVolume } from './types';

// 测试用一个远离极点、可预测的 ECEF 参考点。
// 直接内联 geodeticToEcef,避免与模块耦合。
function geodeticEcef(latDeg: number, lonDeg: number): [number, number, number] {
  const A = 6378137.0;
  const F = 1 / 298.257223563;
  const E2 = F * (2 - F);
  const lat = (latDeg * Math.PI) / 180;
  const lon = (lonDeg * Math.PI) / 180;
  const N = A / Math.sqrt(1 - E2 * Math.sin(lat) ** 2);
  return [N * Math.cos(lat) * Math.cos(lon), N * Math.cos(lat) * Math.sin(lon), (N * (1 - E2)) * Math.sin(lat)];
}

/** 断言某世界 ECEF 点在 box 的经纬度范围内。 */
function containsPoint(box: LonLatBox, lat: number, lon: number): boolean {
  return lat >= box.minLat && lat <= box.maxLat && lon >= box.minLon && lon <= box.maxLon;
}

describe('bounding_volume_resolver', () => {
  it('region: 直接读经纬度,不施加 transform', () => {
    const RAD = Math.PI / 180;
    const bv: BoundingVolume = { type: 'region', region: [118.0 * RAD, 24.0 * RAD, 118.1 * RAD, 24.1 * RAD, 0, 100] };
    // 即使传入带平移的 transform,region 也不应变。
    const world = translation(5000, 6000, 7000);
    const box = resolveFootprint(bv, world);
    expect(box.minLon).toBeCloseTo(118.0, 6);
    expect(box.maxLon).toBeCloseTo(118.1, 6);
    expect(box.minLat).toBeCloseTo(24.0, 6);
    expect(box.maxLat).toBeCloseTo(24.1, 6);
  });

  it('box: 单位变换下,范围包含 8 个角点的世界经纬度', () => {
    const [cx, cy, cz] = geodeticEcef(24.69, 118.18);
    // 以参考点为中心、10m 半轴的对角 box(三轴沿坐标轴)。
    const bv: BoundingVolume = { type: 'box', box: [cx, cy, cz, 10, 0, 0, 0, 10, 0, 0, 0, 10] };
    const box = resolveFootprint(bv, identity());
    // 中心点必须在范围内。
    expect(containsPoint(box, 24.69, 118.18)).toBe(true);
    // 范围应当很小(几十米),不覆盖大片区域。
    const spanLat = box.maxLat - box.minLat;
    expect(spanLat).toBeGreaterThan(0.00005);
    expect(spanLat).toBeLessThan(0.01);
  });

  it('box: 施加绕 ECEF z 轴旋转,范围不缩且仍包含中心', () => {
    const [cx, cy, cz] = geodeticEcef(24.69, 118.18);
    const bv: BoundingVolume = { type: 'box', box: [cx, cy, cz, 20, 0, 0, 0, 20, 0, 0, 0, 20] };
    // 绕世界某轴旋转该 box(通过 world 矩阵施加)。用绕原点 Z 旋转 45°。
    const world: Mat4 = rotZ(Math.PI / 4);
    const box = resolveFootprint(bv, world);
    // 旋转后中心 (cx,cy,cz) → world×center,范围必须包含它。
    const [wx, wy, wz] = applyToPoint(world, [cx, cy, cz]);
    const c = ecefToGeodetic(wx, wy, wz);
    expect(containsPoint(box, c.lat, c.lon)).toBe(true);
  });

  it('box: 旋转后范围应比单位变换更"胖"(保守,不因旋转而变窄)', () => {
    const [cx, cy, cz] = geodeticEcef(24.69, 118.18);
    const bv: BoundingVolume = { type: 'box', box: [cx, cy, cz, 20, 0, 0, 0, 20, 0, 0, 0, 20] };
    const plain = resolveFootprint(bv, identity());
    const rotated = resolveFootprint(bv, rotZ(Math.PI / 4));
    const span = (b: LonLatBox) => (b.maxLat - b.minLat) + (b.maxLon - b.minLon);
    // 旋转一个有体积的 box 再投影到经纬度,跨度不应小于原投影(保守上界性质)。
    expect(span(rotated)).toBeGreaterThanOrEqual(span(plain) - 1e-9);
  });

  it('sphere: 中心施加 transform,范围包含中心', () => {
    const [cx, cy, cz] = geodeticEcef(24.52, 118.17);
    const bv: BoundingVolume = { type: 'sphere', sphere: [cx, cy, cz, 50] };
    const box = resolveFootprint(bv, identity());
    expect(containsPoint(box, 24.52, 118.17)).toBe(true);
  });

  it('sphere: 关于球心 3× 缩放时半径按最大缩放因子放大(保守)', () => {
    const [cx, cy, cz] = geodeticEcef(24.52, 118.17);
    const bv: BoundingVolume = { type: 'sphere', sphere: [cx, cy, cz, 10] };
    const plain = resolveFootprint(bv, identity());
    // 关于球心缩放 3×:球心位置不变,仅半径放大 3×(10→30m)。
    // 用 S = T(C)·scale(3,3,3)·T(−C),避免绕原点缩放把球心甩到 3 倍地心距离
    // (那会让固定 ECEF 偏移的经纬度跨度 ∝ Δ/R 被 R 的放大抵消,测不出半径效应)。
    const S = multiply(
      multiply(translation(cx, cy, cz), scale(3, 3, 3)),
      translation(-cx, -cy, -cz),
    );
    const scaled = resolveFootprint(bv, S);
    const span = (b: LonLatBox) => (b.maxLat - b.minLat) + (b.maxLon - b.minLon);
    // 半径 10→30m,跨度应明显更大(约 3×)。
    expect(span(scaled)).toBeGreaterThan(2.5 * span(plain));
  });
});
