import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { multiply, identity } from './transform_resolver';
import { translation, rotZ } from './testutils';
import { geodeticToEcef } from './geo';
import { buildRouteTileset } from './tileset_generator';
import { parseDataset } from './tileset_parser';
import { buildCutUnits, buildDeepestLeafUnits } from './cut_unit_builder';
import { buildCorridor } from './route_corridor';
import { selectCutUnits } from './tile_selector';
import type { BoundingVolume, CutUnit, Mat4, TileNode } from './types';

/**
 * tileset_generator 测试。
 * 核心不变量:生成后每个子节点的内容世界 = 原 Cut Unit 内容世界,
 * 即 `routeRoot(I) × childTransform × T_local = W_content`。
 * (transform 双施加 / 方向错误都会让该式在 ~10⁶ 米量级上偏离,立刻暴露。)
 */

/** 厦门一带 ECEF 坐标(使合成单元的高程 / region 落在合理量级)。 */
const XIAMEN_ECEF = geodeticToEcef(24.47, 118.08);

/** 近似相等断言(逐分量)。 */
function expectVec(actual: number[], expected: number[], precision = 5): void {
  expect(actual).toHaveLength(expected.length);
  for (let i = 0; i < expected.length; i++) {
    expect(actual[i]!).toBeCloseTo(expected[i]!, precision);
  }
}

/** 一个 box BV:中心 (cx,cy,cz),半轴 half(默认 100m)。 */
function boxAt(cx: number, cy: number, cz: number, half = 100): BoundingVolume {
  return { type: 'box', box: [cx, cy, cz, half, 0, 0, 0, half, 0, 0, 0, half] };
}

interface MkUnitOpts {
  uri: string;
  footprint: { minLon: number; minLat: number; maxLon: number; maxLat: number };
  /** 单元根自身局部 transform(d2 时即被引用文件根 transform)。 */
  transform?: Mat4 | null;
  /** 单元根的累计世界变换;缺省 = transform 单层累计(transform 或单位阵)。 */
  world?: Mat4;
  bv?: BoundingVolume;
  geometricError?: number;
  /** 根为 external 引用节点(d1)时:被引用文件根 transform。 */
  externalChildTransform?: Mat4;
}

/** 构造测试 Cut Unit。d1:isExternal 根 + 唯一 child(被引用文件根)。 */
function mkUnit(o: MkUnitOpts): CutUnit {
  const transform = o.transform ?? null;
  const world = o.world ?? (transform ? transform : identity());
  const isExternal = o.externalChildTransform !== undefined;
  const children = isExternal
    ? [
        {
          uri: 'ext/tileset.json',
          transform: o.externalChildTransform!,
          boundingVolume: boxAt(0, 0, 0),
          geometricError: 5,
          refine: 'REPLACE' as const,
          hasContent: true,
          contentUri: 'ext/model.b3dm',
          children: [],
          isExternal: false,
        },
      ]
    : [];
  return {
    root: {
      uri: o.uri,
      transform,
      boundingVolume: o.bv ?? boxAt(0, 0, 0),
      geometricError: o.geometricError ?? 10,
      refine: 'REPLACE',
      hasContent: !isExternal,
      contentUri: isExternal ? o.uri : 'model.b3dm',
      children,
      isExternal,
    },
    worldTransform: world,
    footprint: o.footprint,
    estimatedBytes: 0,
  };
}

const BASE = '/3dtiles/wuyuan/content';

describe('tileset_generator', () => {
  it('d2 根:引用原 tileset 文件,child transform = W × T⁻¹,内容世界不变', () => {
    const T = translation(100, 200, 300);
    const unit = mkUnit({
      uri: 'BlockAB/tileset.json',
      transform: T,
      footprint: { minLon: 118.0, minLat: 24.4, maxLon: 118.01, maxLat: 24.41 },
    });
    const { tileset } = buildRouteTileset([unit], { contentBaseUrl: BASE });

    const child = (tileset.root as any).children[0];
    expect(child.content.uri).toBe(`${BASE}/BlockAB/tileset.json`);
    // W × T⁻¹ × T = W(内容世界不变量)。
    expectVec(multiply(child.transform, T), unit.worldTransform);
  });

  it('d2 旋转+平移复合:child transform 解耦根 transform,世界不变量仍成立', () => {
    const rootT = multiply(translation(100, 200, 300), rotZ(Math.PI / 6));
    // 数据集根还有一层平移 → 单元世界 = T0 × rootT(与 rootT 不同,考验解耦)。
    const T0 = translation(-500, 100, 20);
    const unit = mkUnit({
      uri: 'BlockCD/tileset.json',
      transform: rootT,
      world: multiply(T0, rootT),
      footprint: { minLon: 118.05, minLat: 24.45, maxLon: 118.06, maxLat: 24.46 },
    });
    const { tileset } = buildRouteTileset([unit], { contentBaseUrl: BASE });
    const child = (tileset.root as any).children[0];
    // 内容世界 = child × rootT = W_content = T0 × rootT。
    expectVec(multiply(child.transform, rootT), unit.worldTransform);
  });

  it('d1 external 引用根:内容世界 = W × T_local,child transform = W', () => {
    const P = translation(100, 0, 0); // 引用节点世界(引用节点自身无 transform)
    const TBlock = translation(0, 50, 0); // 被引用文件根 transform
    const unit = mkUnit({
      uri: 'BlockEF/tileset.json',
      footprint: { minLon: 118.1, minLat: 24.5, maxLon: 118.11, maxLat: 24.51 },
      world: P,
      externalChildTransform: TBlock,
    });
    const { tileset } = buildRouteTileset([unit], { contentBaseUrl: BASE });
    const child = (tileset.root as any).children[0];
    // 被引用文件 = external 根唯一 child 所在文件(相对根完整路径),而非引用节点 contentUri
    // (后者是相对引用节点所在目录的原始 uri,拼接会丢目录前缀 → 404)。
    expect(child.content.uri).toBe(`${BASE}/ext/tileset.json`);
    // 内容世界 = child × TBlock = P × TBlock。
    expectVec(multiply(child.transform, TBlock), multiply(P, TBlock));
    // 且 child transform 应等于引用节点世界 P(解耦掉被引用根 transform)。
    expectVec(child.transform as number[], P);
  });

  it('合成根:无 content,region 为全部命中单元 footprint 并集,geometricError 取最大', () => {
    const units = [
      mkUnit({
        uri: 'A/tileset.json',
        transform: translation(XIAMEN_ECEF[0], XIAMEN_ECEF[1], XIAMEN_ECEF[2]),
        footprint: { minLon: 118.0, minLat: 24.40, maxLon: 118.01, maxLat: 24.41 },
        geometricError: 20,
      }),
      mkUnit({
        uri: 'B/tileset.json',
        transform: translation(XIAMEN_ECEF[0], XIAMEN_ECEF[1], XIAMEN_ECEF[2] + 100),
        footprint: { minLon: 118.02, minLat: 24.43, maxLon: 118.03, maxLat: 24.44 },
        geometricError: 8,
      }),
    ];
    const { tileset } = buildRouteTileset(units, { contentBaseUrl: BASE });
    const root = tileset.root as any;
    expect(root.content).toBeUndefined(); // Synthetic Root 不得带大范围 content
    expect(root.children).toHaveLength(2);
    expect(root.geometricError).toBe(20);

    const r = root.boundingVolume.region as number[];
    expect(r[0]).toBeCloseTo(118.0 * Math.PI / 180, 9);
    expect(r[1]).toBeCloseTo(24.40 * Math.PI / 180, 9);
    expect(r[2]).toBeCloseTo(118.03 * Math.PI / 180, 9);
    expect(r[3]).toBeCloseTo(24.44 * Math.PI / 180, 9);
    expect(r[4]!).toBeLessThan(r[5]!);
    expect(Number.isFinite(r[4]!) && Number.isFinite(r[5]!)).toBe(true);
  });

  it('子节点 BV 统一为保守 region(三种源 BV 都覆盖),高度范围有限', () => {
    const sphereUnit = mkUnit({
      uri: 'S/tileset.json',
      transform: translation(XIAMEN_ECEF[0], XIAMEN_ECEF[1], XIAMEN_ECEF[2]),
      bv: { type: 'sphere', sphere: [0, 0, 0, 200] },
      footprint: { minLon: 118.05, minLat: 24.45, maxLon: 118.06, maxLat: 24.46 },
    });
    const regionUnit = mkUnit({
      uri: 'R/tileset.json',
      transform: translation(0, 0, 0),
      bv: {
        type: 'region',
        region: [
          118.07 * Math.PI / 180, 24.47 * Math.PI / 180,
          118.08 * Math.PI / 180, 24.48 * Math.PI / 180,
          -10, 90,
        ],
      },
      footprint: { minLon: 118.07, minLat: 24.47, maxLon: 118.08, maxLat: 24.48 },
    });
    const { tileset } = buildRouteTileset([sphereUnit, regionUnit], { contentBaseUrl: BASE });
    for (const child of (tileset.root as any).children) {
      expect(child.boundingVolume.type).toBe('region');
      const r = child.boundingVolume.region as number[];
      expect(Number.isFinite(r[4]!) && Number.isFinite(r[5]!)).toBe(true);
      expect(r[4]!).toBeLessThan(r[5]!);
    }
  });

  it('rootGeometricError:合成根取原数据集根(大于命中单元),保证下探', () => {
    const unit = mkUnit({
      uri: 'A/tileset.json',
      transform: translation(XIAMEN_ECEF[0], XIAMEN_ECEF[1], XIAMEN_ECEF[2]),
      footprint: { minLon: 118.0, minLat: 24.4, maxLon: 118.01, maxLat: 24.41 },
      geometricError: 20,
    });
    const noOpt = buildRouteTileset([unit], { contentBaseUrl: BASE });
    expect((noOpt.tileset.root as any).geometricError).toBe(20);
    // 传入原数据集根 → 合成根必须用更大的值(否则 Cesium 远处停在空根,单元不加载)。
    const withRoot = buildRouteTileset([unit], { contentBaseUrl: BASE, rootGeometricError: 3600 });
    expect((withRoot.tileset.root as any).geometricError).toBe(3600);
    expect(withRoot.tileset.geometricError).toBe(3600);
    // 数据根小于单元最大时,仍以单元最大为准(兜底)。
    const below = buildRouteTileset([unit], { contentBaseUrl: BASE, rootGeometricError: 5 });
    expect((below.tileset.root as any).geometricError).toBe(20);
  });

  it('asset 沿用原数据集(gltfUpAxis 等),缺省给 1.0', () => {
    const unit = mkUnit({
      uri: 'A/tileset.json',
      transform: translation(0, 0, 0),
      footprint: { minLon: 118.0, minLat: 24.4, maxLon: 118.01, maxLat: 24.41 },
    });
    const withAsset = buildRouteTileset([unit], {
      contentBaseUrl: BASE,
      asset: { version: '0.0', gltfUpAxis: 'Z' },
    });
    expect(withAsset.tileset.asset).toEqual({ version: '0.0', gltfUpAxis: 'Z' });

    const noAsset = buildRouteTileset([unit], { contentBaseUrl: BASE });
    expect(noAsset.tileset.asset).toEqual({ version: '1.0' });
  });

  it('空选(units=[]):不抛错,region 合法(有限),children 为空', () => {
    const { tileset } = buildRouteTileset([], { contentBaseUrl: BASE });
    const root = tileset.root as any;
    expect(root.children).toEqual([]);
    for (const v of root.boundingVolume.region as number[]) {
      expect(Number.isFinite(v)).toBe(true);
    }
  });
});

// ---- 真实数据回归:五缘湾(数据缺失则跳过)----
const WUYUAN = '/Users/yehong/Downloads/terra_b3dms';

describe.skipIf(!fs.existsSync(WUYUAN))('tileset_generator(真实数据:五缘湾)', () => {
  it('生成 route tileset 后,每个子节点内容世界与原始单元世界一致(无双重变换)', () => {
    const { root, meta } = parseDataset(WUYUAN);
    const { units } = buildCutUnits(root, { targetMeters: 100 });
    expect(units.length).toBeGreaterThan(0);
    // 数据集根无 transform → 单元世界应 = 块根自身 transform(含 ECEF 平移,量级 10⁶)。
    expect(meta.version).toBe('0.0');

    // 全部单元走一次生成,验证每个 child。
    const { tileset } = buildRouteTileset(units, { contentBaseUrl: '/3dtiles/wuyuan/content' });
    const rootT = tileset.root as any;
    expect(rootT.content).toBeUndefined();
    expect(rootT.children).toHaveLength(units.length);

    for (let i = 0; i < units.length; i++) {
      const u = units[i]!;
      const child = rootT.children[i] as any;
      // d1(external 引用根)与 d2(含内容块根)统一:T_local / W_content 取法不同。
      const TLocal = u.root.isExternal
        ? (u.root.children[0]?.transform ?? identity())
        : (u.root.transform ?? identity());
      const WContent = u.root.isExternal
        ? multiply(u.worldTransform, TLocal)
        : u.worldTransform;
      // 内容世界不变量:child × T_local = W_content(无双重变换)。
      const rebuilt = multiply(child.transform, TLocal);
      for (let k = 0; k < 16; k++) {
        expect(rebuilt[k]).toBeCloseTo(WContent[k]!, 4);
      }
      // content 指向被引用文件(.json),且子 BV 为 region。
      const expectedRel = u.root.isExternal
        ? (u.root.children[0]?.uri ?? u.root.contentUri)
        : u.root.uri;
      expect(String(child.content.uri)).toBe(`/3dtiles/wuyuan/content/${expectedRel}`);
      expect(child.boundingVolume.type).toBe('region');
      // 单元 footprint 落在子 region 内(保守,允许多选)。
      const r = child.boundingVolume.region as number[];
      expect(u.footprint.maxLon * Math.PI / 180).toBeLessThanOrEqual(r[2]! + 1e-9);
      expect(u.footprint.maxLat * Math.PI / 180).toBeLessThanOrEqual(r[3]! + 1e-9);
    }

    // 东西向中央航线:生成数量 = 选中数量,root geometricError = 命中单元最大。
    const allFp = units.reduce(
      (a, u) => ({
        minLon: Math.min(a.minLon, u.footprint.minLon),
        maxLon: Math.max(a.maxLon, u.footprint.maxLon),
        minLat: Math.min(a.minLat, u.footprint.minLat),
        maxLat: Math.max(a.maxLat, u.footprint.maxLat),
      }),
      units[0]!.footprint,
    );
    const route: [number, number, number][] = [
      [allFp.minLon + (allFp.maxLon - allFp.minLon) * 0.12, allFp.minLat + (allFp.maxLat - allFp.minLat) * 0.5, 100],
      [allFp.minLon + (allFp.maxLon - allFp.minLon) * 0.88, allFp.minLat + (allFp.maxLat - allFp.minLat) * 0.5, 100],
    ];
    const corridor = buildCorridor(route, 300, 1.3);
    const sel = selectCutUnits(corridor, units);
    expect(sel.selected.length).toBeGreaterThan(0);
    const selTileset = buildRouteTileset(sel.selected, { contentBaseUrl: '/3dtiles/wuyuan/content' });
    expect((selTileset.tileset.root as any).children).toHaveLength(sel.selected.length);
    // 合成根 region 覆盖全部命中单元(经度并集检查)。
    const rootRegion = (selTileset.tileset.root as any).boundingVolume.region as number[];
    let minLon = Infinity, maxLon = -Infinity;
    for (const u of sel.selected) {
      minLon = Math.min(minLon, u.footprint.minLon);
      maxLon = Math.max(maxLon, u.footprint.maxLon);
    }
    expect(rootRegion[0]!).toBeLessThanOrEqual(minLon * Math.PI / 180 + 1e-9);
    expect(rootRegion[2]!).toBeGreaterThanOrEqual(maxLon * Math.PI / 180 - 1e-9);
  });
});

describe('tileset_generator(leafMode 最深叶子扁平)', () => {
  it('叶子 tile:transform = 累计世界变换,content = 叶子 b3dm,ge 保持真实值;根无 content', () => {
    const leaf = (uri: string, contentUri: string, ge: number): TileNode => ({
      uri, transform: null, boundingVolume: boxAt(0, 0, 0),
      geometricError: ge, refine: 'REPLACE', hasContent: true, contentUri, children: [], isExternal: false,
    });
    const root: TileNode = {
      uri: 'tileset.json', transform: translation(XIAMEN_ECEF[0], XIAMEN_ECEF[1], XIAMEN_ECEF[2]),
      boundingVolume: boxAt(0, 0, 0), geometricError: 100, refine: 'REPLACE', hasContent: false,
      children: [
        leaf('Blocks/A_L17.json', 'A_L18.b3dm', 0.035),
        leaf('Blocks/B_L17.json', 'B_L18.b3dm', 0.028),
      ],
      isExternal: false,
    };
    const units = buildDeepestLeafUnits(root);
    expect(units).toHaveLength(2);
    const { tileset } = buildRouteTileset(units, {
      contentBaseUrl: BASE, leafMode: true, rootGeometricError: 3600,
    });
    const r = tileset.root as any;
    expect(r.content).toBeUndefined(); // 合成根无 content(不带整区低精度模型)
    expect(r.geometricError).toBe(3600);
    expect(r.children).toHaveLength(2);
    // 叶子 transform = 累计世界变换(根平移摊平到叶子,无双重变换);content = 各自 b3dm;ge 真实值。
    const c0 = r.children[0];
    expectVec(c0.transform, units[0]!.worldTransform);
    expect(c0.content.uri).toBe(`${BASE}/Blocks/A_L18.b3dm`);
    expect(c0.geometricError).toBe(0.035);
    const c1 = r.children[1];
    expect(c1.content.uri).toBe(`${BASE}/Blocks/B_L18.b3dm`);
    expect(c1.geometricError).toBe(0.028);
    // 叶子 BV 统一为保守 region(与既有生成一致)。
    expect(c0.boundingVolume.type).toBe('region');
  });

  it('leafMode 未传 rootGeometricError:合成根 ge = 最大叶子 ge(调用方应传足够大的根 ge,否则远处不下探)', () => {
    const unit = {
      root: {
        uri: 'Blocks/A_L17.json', transform: null, boundingVolume: boxAt(0, 0, 0),
        geometricError: 0.035, refine: 'REPLACE' as const, hasContent: true,
        contentUri: 'A_L18.b3dm', children: [], isExternal: false,
      },
      worldTransform: identity(),
      footprint: { minLon: 118.0, minLat: 24.4, maxLon: 118.01, maxLat: 24.41 },
      estimatedBytes: 0,
      contentFileRel: 'Blocks/A_L18.b3dm',
    };
    const { tileset } = buildRouteTileset([unit], { contentBaseUrl: BASE, leafMode: true });
    expect((tileset.root as any).geometricError).toBe(0.035);
  });
});

describe.skipIf(!fs.existsSync(WUYUAN))('tileset_generator(真实数据:五缘湾,leafMode 100m 航带)', () => {
  it('选中最深叶子 → 扁平 route tileset:transform 与原始世界一致,全部 content URI 可访问且唯一', () => {
    const { root } = parseDataset(WUYUAN);
    const units = buildDeepestLeafUnits(root);
    expect(units.length).toBeGreaterThan(0);

    // 东西向中央航线,50m 业务 Buffer(筛选窗口 = 50 × 1.3 = 65m,防边缘缺块)。
    const allFp = units.reduce(
      (a, u) => ({
        minLon: Math.min(a.minLon, u.footprint.minLon),
        maxLon: Math.max(a.maxLon, u.footprint.maxLon),
        minLat: Math.min(a.minLat, u.footprint.minLat),
        maxLat: Math.max(a.maxLat, u.footprint.maxLat),
      }),
      units[0]!.footprint,
    );
    const route: [number, number, number][] = [
      [allFp.minLon + (allFp.maxLon - allFp.minLon) * 0.12, allFp.minLat + (allFp.maxLat - allFp.minLat) * 0.5, 100],
      [allFp.minLon + (allFp.maxLon - allFp.minLon) * 0.88, allFp.minLat + (allFp.maxLat - allFp.minLat) * 0.5, 100],
    ];
    const corridor = buildCorridor(route, 50, 1.3);
    const sel = selectCutUnits(corridor, units);
    expect(sel.selected.length).toBeGreaterThan(0);

    const { tileset } = buildRouteTileset(sel.selected, {
      contentBaseUrl: '/3dtiles/wuyuan/content',
      leafMode: true,
      rootGeometricError: root.geometricError,
    });
    const r = tileset.root as any;
    expect(r.content).toBeUndefined();
    expect(r.children).toHaveLength(sel.selected.length);

    const seen = new Set<string>();
    for (let i = 0; i < sel.selected.length; i++) {
      const u = sel.selected[i]!;
      const c = r.children[i] as any;
      // 叶子 transform = 原始累计世界变换(无双重变换)。
      for (let k = 0; k < 16; k++) expect(c.transform[k]).toBeCloseTo(u.worldTransform[k]!, 4);
      // content 指向叶子 b3dm,且磁盘上真实存在(404 回归)。
      const rel = String(c.content.uri).replace(/^\/3dtiles\/wuyuan\/content\//, '');
      expect(fs.existsSync(path.join(WUYUAN, rel))).toBe(true);
      expect(seen.has(rel)).toBe(false); // 无重复 content URI(每叶一个 b3dm)
      seen.add(rel);
      expect(c.boundingVolume.type).toBe('region');
    }
  });
});
