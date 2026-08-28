import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import { SpatialIndex } from './spatial_index';
import type { LonLatBox } from './bounding_volume_resolver';
import { buildCutUnits } from './cut_unit_builder';
import { parseDataset } from './tileset_parser';
import { buildCorridor, corridorBBox } from './route_corridor';
import type { CutUnit } from './types';

/** 带 footprint 的最小可索引项(与 CutUnit 结构同形,测试只关心 bbox)。 */
interface Item {
  id: string;
  fp: LonLatBox;
}

function bboxOf(it: Item): LonLatBox {
  return it.fp;
}

/** 与实现一致的轴对齐 bbox 相交判定(测试独立重算,不 import 实现私有函数)。 */
function intersects(a: LonLatBox, b: LonLatBox): boolean {
  return (
    a.maxLon >= b.minLon && a.minLon <= b.maxLon &&
    a.maxLat >= b.minLat && a.minLat <= b.maxLat
  );
}

/** 暴力法:返回所有 bbox 与 window 相交的项(作为正确性基准)。 */
function bruteForce(items: Item[], window: LonLatBox): Set<string> {
  const out = new Set<string>();
  for (const it of items) if (intersects(it.fp, window)) out.add(it.id);
  return out;
}

/** 生成 rows×cols 的确定性网格项:每个 footprint 是 0.01° 的方块,按行列铺开。 */
function grid(rows: number, cols: number): Item[] {
  const items: Item[] = [];
  const cell = 0.01;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const minLon = 118 + c * cell;
      const minLat = 24 + r * cell;
      items.push({
        id: `${r}_${c}`,
        fp: { minLon, minLat, maxLon: minLon + cell, maxLat: minLat + cell },
      });
    }
  }
  return items;
}

describe('spatial_index(STR 批量装载,纯几何)', () => {
  it('空装载:size=0,query 返回空', () => {
    const idx = new SpatialIndex<Item>(bboxOf);
    idx.build([]);
    expect(idx.size).toBe(0);
    expect(idx.query({ minLon: 0, minLat: 0, maxLon: 1, maxLat: 1 })).toEqual([]);
  });

  it('单点:窗口包含命中、不相交不中', () => {
    const it: Item = { id: 'a', fp: { minLon: 118, minLat: 24, maxLon: 118.01, maxLat: 24.01 } };
    const idx = new SpatialIndex<Item>(bboxOf);
    idx.build([it]);
    expect(idx.size).toBe(1);
    // 包含:
    const hit = idx.query({ minLon: 117.99, minLat: 23.99, maxLon: 118.02, maxLat: 24.02 });
    expect(hit.map((x) => x.id)).toContain('a');
    // 不相交(东移很远):
    const miss = idx.query({ minLon: 119, minLat: 24, maxLon: 119.01, maxLat: 24.01 });
    expect(miss).toEqual([]);
  });

  it('网格:query 结果与暴力法一致(多个窗口,含只覆盖一角)', () => {
    const items = grid(8, 10); // 80 项,足以触发多层 STR 打包
    const idx = new SpatialIndex<Item>(bboxOf);
    idx.build(items);
    expect(idx.size).toBe(80);

    const windows: LonLatBox[] = [
      { minLon: 118, minLat: 24, maxLon: 118.1, maxLat: 24.1 },          // 覆盖左下 10×10 的一部分
      { minLon: 118.03, minLat: 24.03, maxLon: 118.07, maxLat: 24.05 },  // 中央小窗
      { minLon: 118.5, minLat: 24.5, maxLon: 119, maxLat: 25 },          // 全在数据外 → 空
      { minLon: 117, minLat: 23, maxLon: 120, maxLat: 26 },              // 全包 → 全中
      // 恰好压在网格线上:cell=0.01,窗口 minLon=118.02(= c 边界)→ 与该列及前列边接触,保守判定相交。
      { minLon: 118.02, minLat: 24.02, maxLon: 118.021, maxLat: 24.021 },
    ];

    for (const w of windows) {
      const got = new Set(idx.query(w).map((x) => x.id));
      const exp = bruteForce(items, w);
      expect(got, `window=${JSON.stringify(w)}`).toEqual(exp);
    }
  });

  it('边接触算相交(保守,宁多勿漏)', () => {
    // 项右边缘 x=118.01,窗口左边缘 x=118.01 → 共线接触,应命中。
    const it: Item = { id: 'a', fp: { minLon: 118, minLat: 24, maxLon: 118.01, maxLat: 24.01 } };
    const idx = new SpatialIndex<Item>(bboxOf);
    idx.build([it]);
    const got = idx.query({ minLon: 118.01, minLat: 24, maxLon: 118.02, maxLat: 24.01 });
    expect(got.map((x) => x.id)).toContain('a');
  });

  it('capacity 下限:capacity<1 抛错', () => {
    expect(() => new SpatialIndex<Item>(bboxOf, 0)).toThrow(/capacity/);
  });

  it('重新 build 会清空旧数据(计数跟随新装载)', () => {
    const idx = new SpatialIndex<Item>(bboxOf);
    idx.build(grid(3, 3)); // 9 项
    expect(idx.size).toBe(9);
    idx.build([]);
    expect(idx.size).toBe(0);
    expect(idx.query({ minLon: 118, minLat: 24, maxLon: 119, maxLat: 25 })).toEqual([]);
  });
});

// ---- 真实数据:五缘湾 Cut Unit footprint 建索引 ----
const WUYUAN = '/Users/yehong/Downloads/terra_b3dms';

describe.skipIf(!fs.existsSync(WUYUAN))('spatial_index(真实数据:五缘湾 Cut Unit)', () => {
  it('走廊 bbox 查询:命中集 == 暴力法(粗筛不漏、不重复)', () => {
    const { root } = parseDataset(WUYUAN);
    const { units } = buildCutUnits(root, { targetMeters: 100 }); // 23 个顶层块
    const idx = new SpatialIndex<CutUnit>((u) => u.footprint);
    idx.build(units);
    expect(idx.size).toBe(units.length);

    // 走廊:中央一条东西向(±0.002° lon @ 中点 lat),buffer 500m。
    const fpAll = unionAll(units.map((u) => u.footprint));
    const cLat = (fpAll.minLat + fpAll.maxLat) / 2;
    const cLon = (fpAll.minLon + fpAll.maxLon) / 2;
    const corridor = buildCorridor([[cLon - 0.002, cLat, 100], [cLon + 0.002, cLat, 100]], 500, 1.3);
    const window = corridorBBox(corridor);

    const got = idx.query(window);
    const gotIds = new Set(got.map((u) => u.root.uri));
    // 无重复:query 不得返回同一单元两次。
    expect(gotIds.size).toBe(got.length);
    // 与暴力法完全一致(粗筛的"相交"语义就是 bbox 相交,应逐一对齐)。
    const exp = new Set(units.filter((u) => intersects(u.footprint, window)).map((u) => u.root.uri));
    expect(gotIds).toEqual(exp);
    // 命中集应是全量真子集或全集,但必须非空(走廊穿过数据中央)。
    expect(got.length).toBeGreaterThan(0);
  });
});

/** 合并一组 footprint 为总包围盒。 */
function unionAll(bxs: LonLatBox[]): LonLatBox {
  let minLon = Infinity, minLat = Infinity, maxLon = -Infinity, maxLat = -Infinity;
  for (const b of bxs) {
    if (b.minLon < minLon) minLon = b.minLon;
    if (b.maxLon > maxLon) maxLon = b.maxLon;
    if (b.minLat < minLat) minLat = b.minLat;
    if (b.maxLat > maxLat) maxLat = b.maxLat;
  }
  return { minLon, minLat, maxLon, maxLat };
}
