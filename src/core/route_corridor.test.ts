import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import {
  buildCorridor,
  corridorIntersectsFootprint,
  corridorBBox,
  makeEnuTransform,
  toEnu,
  fromEnu,
} from './route_corridor';
import type { LonLatBox } from './bounding_volume_resolver';
import { resolveFootprint } from './bounding_volume_resolver';
import { parseDataset } from './tileset_parser';
import { resolveTree } from './transform_resolver';

/**
 * route_corridor 测试。
 * 距离判定的米数换算与实现一致:1°lat=111132m,1°lon=111132·cos(lat0)m(lat0 取航线均值)。
 * 测试纬度取 24°(厦门),cos(24°)≈0.9135 → 1°lon≈101523m,便于把"米"换算成"度"手工推期望。
 */
const M_PER_DEG_LAT = 111132;
const M_PER_DEG_LON_24 = 111132 * Math.cos((24 * Math.PI) / 180); // ≈101523

describe('route_corridor(纯几何,Local ENU)', () => {
  it('ENU 投影 roundtrip:toEnu 再 fromEnu 回到原经纬度', () => {
    const t = makeEnuTransform({ lon: 118, lat: 24 });
    const [e, n] = toEnu(t, 118.01, 24.005);
    const back = fromEnu(t, e, n);
    expect(back.lon).toBeCloseTo(118.01, 9);
    expect(back.lat).toBeCloseTo(24.005, 9);
  });

  it('effectiveBufferMeters = bufferMeters * safetyMargin(默认 margin=1.3)', () => {
    const c = buildCorridor([[118, 24, 100], [118.01, 24, 100]], 100);
    expect(c.safetyMargin).toBe(1.3);
    expect(c.effectiveBufferMeters).toBeCloseTo(130, 6);
    const c2 = buildCorridor([[118, 24, 100], [118.01, 24, 100]], 100, 1.5);
    expect(c2.effectiveBufferMeters).toBeCloseTo(150, 6);
  });

  it('空航线抛错', () => {
    expect(() => buildCorridor([], 100)).toThrow(/航线为空/);
  });

  // 东西向航线:原点(118,24)→(118.01,24),长 ≈0.01°lon ≈1015m,沿 lat=24。
  const EW: [number, number, number][] = [
    [118.0, 24.0, 100],
    [118.01, 24.0, 100],
  ];

  it('穿过航线(矩形压住折线):相交 = true', () => {
    const c = buildCorridor(EW, 100, 1.3);
    // 矩形横跨 lon=118.005(折线中点),lat 覆盖 24 → 折线穿过,距离 0。
    const fp: LonLatBox = {
      minLon: 118.0049, maxLon: 118.0051,
      minLat: 23.9999, maxLat: 24.0001,
    };
    expect(corridorIntersectsFootprint(c, fp)).toBe(true);
  });

  it('远离航线(水平间隙 305m > effective 130m):相交 = false', () => {
    const c = buildCorridor(EW, 100, 1.3); // effective=130m
    // 矩形 minLon 在折线末端(118.010)以东 0.003° ≈305m,lat 覆盖 24 → 纯水平间隙。
    const fp: LonLatBox = {
      minLon: 118.013, maxLon: 118.017,
      minLat: 23.998, maxLat: 24.002,
    };
    expect(corridorIntersectsFootprint(c, fp)).toBe(false);
  });

  it('保守边界:矩形完全在航线端点东北、最近角点距端点 ~120m < effective 130m → true(宁多勿漏)', () => {
    const c = buildCorridor(EW, 100, 1.3); // effective=130m
    // 最近角点 (minLon,minLat) 相对折线末端 (118.010,24.000) 偏东 80m、偏北 90m → hypot≈120m。
    const dLon = 80 / M_PER_DEG_LON_24;
    const dLat = 90 / M_PER_DEG_LAT;
    const fp: LonLatBox = {
      minLon: 118.01 + dLon, maxLon: 118.01 + dLon + 0.001,
      minLat: 24.0 + dLat, maxLat: 24.0 + dLat + 0.001,
    };
    expect(corridorIntersectsFootprint(c, fp)).toBe(true);
  });

  it('同一矩形在更大 buffer 下相交(130m 不中、200m 中):筛选半径随 buffer 收缩', () => {
    // 最近角点 ≈120m。effective=130m(100*1.3)应中;换业务 50m→effective 65m 应不中。
    const fp: LonLatBox = {
      minLon: 118.01 + 80 / M_PER_DEG_LON_24, maxLon: 118.01 + 80 / M_PER_DEG_LON_24 + 0.001,
      minLat: 24.0 + 90 / M_PER_DEG_LAT, maxLat: 24.0 + 90 / M_PER_DEG_LAT + 0.001,
    };
    expect(corridorIntersectsFootprint(buildCorridor(EW, 100, 1.3), fp)).toBe(true);  // eff 130 ≥ 120
    expect(corridorIntersectsFootprint(buildCorridor(EW, 50, 1.3), fp)).toBe(false); // eff 65 < 120
  });

  it('单点航线(无段):用点到矩形距离判定', () => {
    const c = buildCorridor([[118.0, 24.0, 100]], 100, 1.3);
    // 覆盖单点的矩形 → true
    expect(
      corridorIntersectsFootprint(c, { minLon: 117.999, maxLon: 118.001, minLat: 23.999, maxLat: 24.001 }),
    ).toBe(true);
    // 东偏 0.01° ≈1015m > 130m → false
    expect(
      corridorIntersectsFootprint(c, { minLon: 118.011, maxLon: 118.013, minLat: 23.999, maxLat: 24.001 }),
    ).toBe(false);
  });

  it('走廊外轮廓:点数合理(折线两侧 + 两端弧)且整体 bbox 包住航线', () => {
    const c = buildCorridor(EW, 100, 1.3);
    // 2 点:左侧 2 + 右端弧 7 + 右侧 2 + 左端弧 7 = 18
    expect(c.outline.length).toBe(18);
    const bb = corridorBBox(c);
    // 航线首末点都应落在轮廓 bbox 内(走廊必然包住自身)。
    expect(bb.minLon).toBeLessThanOrEqual(118.0);
    expect(bb.maxLon).toBeGreaterThanOrEqual(118.01);
    expect(bb.minLat).toBeLessThanOrEqual(24.0);
    expect(bb.maxLat).toBeGreaterThanOrEqual(24.0);
  });
});

// ---- 真实数据:五缘湾(片状) ----
const WUYUAN = '/Users/yehong/Downloads/terra_b3dms';

describe.skipIf(!fs.existsSync(WUYUAN))('route_corridor(真实数据:五缘湾)', () => {
  it('跨数据集中央的走廊命中根 footprint;远离(100km 外)不命中', () => {
    const { root } = parseDataset(WUYUAN);
    const worldOf = resolveTree(root);
    const fp = resolveFootprint(root.boundingVolume, worldOf.get(root)!);

    // 中央一条短东西向走廊(lat 取范围中点,lon 取中央 0.002°)。
    const cLat = (fp.minLat + fp.maxLat) / 2;
    const cLon = (fp.minLon + fp.maxLon) / 2;
    const route: [number, number, number][] = [
      [cLon - 0.001, cLat, 100],
      [cLon + 0.001, cLat, 100],
    ];
    const inside = buildCorridor(route, 500, 1.3);
    expect(corridorIntersectsFootprint(inside, fp)).toBe(true);

    // 100km 外的走廊:lon 东移 1°(≈100km),绝不命中。
    const far = buildCorridor([[cLon + 1.0, cLat, 100], [cLon + 1.01, cLat, 100]], 500, 1.3);
    expect(corridorIntersectsFootprint(far, fp)).toBe(false);
  });
});
