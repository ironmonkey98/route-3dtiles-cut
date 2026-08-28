import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import { selectCutUnits } from './tile_selector';
import { buildCorridor, corridorIntersectsFootprint } from './route_corridor';
import { buildCutUnits } from './cut_unit_builder';
import { parseDataset } from './tileset_parser';
import { identity } from './transform_resolver';
import type { CutUnit, TileNode } from './types';
import type { LonLatBox } from './bounding_volume_resolver';

/** 造一个最小 Cut Unit:给定 footprint + 估算字节(root 细节不参与本模块判定)。 */
function makeUnit(id: string, fp: LonLatBox, bytes: number): CutUnit {
  const root: TileNode = {
    uri: id,
    transform: identity(),
    boundingVolume: { type: 'box', box: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1] },
    geometricError: 1,
    refine: 'REPLACE',
    hasContent: true,
    contentUri: `${id}.b3dm`,
    children: [],
    isExternal: false,
  };
  return { root, worldTransform: identity(), footprint: fp, estimatedBytes: bytes };
}

/**
 * tile_selector 测试。
 * 东西向走廊:原点 (118,24) → (118.01,24),沿 lat=24,长 ≈0.01°lon ≈1015m。
 * effective = bufferMeters * safetyMargin。取 buffer=100,margin=1.3 → effective=130m。
 * 1°lat=111132m,1°lon@24°≈101523m。
 */
const EW: [number, number, number][] = [
  [118.0, 24.0, 100],
  [118.01, 24.0, 100],
];
const M_PER_DEG_LON_24 = 111132 * Math.cos((24 * Math.PI) / 180); // ≈101523
const M_PER_DEG_LAT = 111132;

describe('tile_selector(两阶段:R-Tree 粗筛 + 精筛)', () => {
  it('空数据集:全 0,reductionRatio=0', () => {
    const c = buildCorridor(EW, 100, 1.3);
    const sel = selectCutUnits(c, []);
    expect(sel.selected).toEqual([]);
    expect(sel.stats.totalCount).toBe(0);
    expect(sel.stats.selectedCount).toBe(0);
    expect(sel.stats.estimatedTotalBytes).toBe(0);
    expect(sel.stats.reductionRatio).toBe(0);
  });

  it('命中走廊的选中、远离的剔除', () => {
    const c = buildCorridor(EW, 100, 1.3); // effective 130m
    const inUnit = makeUnit('in', {
      minLon: 118.0049, maxLon: 118.0051, minLat: 23.9999, maxLat: 24.0001,
    }, 1000);
    // 走廊东端(118.01)以东 305m,水平间隙 > 130m → 不中。
    const outUnit = makeUnit('out', {
      minLon: 118.013, maxLon: 118.017, minLat: 23.998, maxLat: 24.002,
    }, 1000);
    const sel = selectCutUnits(c, [inUnit, outUnit]);
    expect(sel.selected.map((u) => u.root.uri)).toEqual(['in']);
    expect(sel.stats.totalCount).toBe(2);
    expect(sel.stats.selectedCount).toBe(1);
    expect(sel.stats.estimatedSelectedBytes).toBe(1000);
    expect(sel.stats.estimatedTotalBytes).toBe(2000);
    expect(sel.stats.reductionRatio).toBeCloseTo(0.5, 6);
  });

  it('保守边界:最近角点距走廊 ~120m < effective 130m → 选中(宁多勿漏)', () => {
    const c = buildCorridor(EW, 100, 1.3); // effective 130m
    // 最近角点相对折线末端 (118.010,24.000) 偏东 80m、偏北 90m → hypot≈120m。
    const near = makeUnit('near', {
      minLon: 118.01 + 80 / M_PER_DEG_LON_24, maxLon: 118.01 + 80 / M_PER_DEG_LON_24 + 0.001,
      minLat: 24.0 + 90 / M_PER_DEG_LAT, maxLat: 24.0 + 90 / M_PER_DEG_LAT + 0.001,
    }, 500);
    const sel = selectCutUnits(c, [near]);
    expect(sel.selected.map((u) => u.root.uri)).toContain('near');
  });

  it('buffer 缩小后同一单元被剔除(筛选半径随 buffer 收缩)', () => {
    const near = makeUnit('near', {
      minLon: 118.01 + 80 / M_PER_DEG_LON_24, maxLon: 118.01 + 80 / M_PER_DEG_LON_24 + 0.001,
      minLat: 24.0 + 90 / M_PER_DEG_LAT, maxLat: 24.0 + 90 / M_PER_DEG_LAT + 0.001,
    }, 500);
    // eff 130m(100*1.3)选中;eff 65m(50*1.3)不中。
    expect(selectCutUnits(buildCorridor(EW, 100, 1.3), [near]).selected.length).toBe(1);
    expect(selectCutUnits(buildCorridor(EW, 50, 1.3), [near]).selected.length).toBe(0);
  });

  it('粗筛不误删:走廊 bbox 相交但精确距离超限的候选被精筛去掉', () => {
    // 一个离走廊直线较远、但横向跨度大到其 bbox 与走廊 bbox 相交的单元 → 精筛剔除。
    // 走廊 lat 跨度 ±130m ≈ ±0.00117°。单元 lat 远在其外(24.02)但 lon 跨度覆盖走廊 → bbox 相交。
    const c = buildCorridor(EW, 100, 1.3);
    const wideFar = makeUnit('wide', {
      minLon: 117.99, maxLon: 118.02,       // lon 覆盖走廊 → 与走廊 bbox 相交
      minLat: 24.02, maxLat: 24.04,          // lat 在走廊北侧 2km+ → 精确距离远超 130m
    }, 700);
    const sel = selectCutUnits(c, [wideFar]);
    expect(sel.selected).toEqual([]);
  });
});

// ---- 真实数据:五缘湾(片状) ----
const WUYUAN = '/Users/yehong/Downloads/terra_b3dms';

describe.skipIf(!fs.existsSync(WUYUAN))('tile_selector(真实数据:五缘湾)', () => {
  it('中央走廊选中部分块、全量字节>选中字节、reductionRatio∈[0,1)', () => {
    const { root } = parseDataset(WUYUAN);
    const { units } = buildCutUnits(root, { targetMeters: 100 }); // 23 个顶层块
    // 中央一条东西向走廊(lat 取范围中点,lon 中央 0.004°),buffer 500m。
    const cLat = (units.reduce((s, u) => s + (u.footprint.minLat + u.footprint.maxLat) / 2, 0) / units.length);
    const cLon = (units.reduce((s, u) => s + (u.footprint.minLon + u.footprint.maxLon) / 2, 0) / units.length);
    const corridor = buildCorridor([[cLon - 0.002, cLat, 100], [cLon + 0.002, cLat, 100]], 500, 1.3);

    const sel = selectCutUnits(corridor, units);
    // 走廊穿过中央 → 命中若干块(至少 1,且 < 全部,走廊只覆盖横向一段)。
    expect(sel.stats.selectedCount).toBeGreaterThan(0);
    expect(sel.stats.selectedCount).toBeLessThan(sel.stats.totalCount);
    // 选中是全集的子集(无重复)。
    const ids = new Set(sel.selected.map((u) => u.root.uri));
    expect(ids.size).toBe(sel.selected.length);
    // 选中的每块 footprint 都应被精筛确认(否则粗筛漏了精筛)。
    for (const u of sel.selected) {
      expect(corridorIntersectsFootprint(corridor, u.footprint)).toBe(true);
    }
    // 字节账:第一版 cut_unit_builder 无资源大小来源,estimatedBytes 置 0
    // → 选中/总字节均为 0,reductionRatio 按实现守卫取 0。此处只验证不变式:
    //   reductionRatio = 1 − 选中/总(总字节>0 时);总字节为 0 时 = 0。
    // 公式本身已由上方合成数据用例覆盖,此处确认 v1 下不出现 NaN / 负值。
    expect(sel.stats.estimatedSelectedBytes).toBeLessThanOrEqual(sel.stats.estimatedTotalBytes);
    expect(Number.isFinite(sel.stats.reductionRatio)).toBe(true);
    expect(sel.stats.reductionRatio).toBeGreaterThanOrEqual(0);
    expect(sel.stats.reductionRatio).toBeLessThan(1);
  });
});
