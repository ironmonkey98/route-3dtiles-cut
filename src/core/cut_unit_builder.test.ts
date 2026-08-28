import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import { buildCutUnits, buildDeepestLeafUnits, type CutUnitBuildResult } from './cut_unit_builder';
import { parseDataset, type TilesetFileReader } from './tileset_parser';
import { identity, multiply, applyToPoint } from './transform_resolver';
import { translation } from './testutils';
import { ecefToGeodetic } from './geo';
import type { BoundingVolume, Mat4, TileNode } from './types';

const RAD = Math.PI / 180;

/** 以 (lat, lon) 为中心、半轴 (w, s) 米(沿 ECEF X/Y 轴)的 box BV。 */
function boxAt(lat: number, lon: number, w: number, s: number): BoundingVolume {
  const [cx, cy, cz] = geodeticEcef(lat, lon);
  return { type: 'box', box: [cx, cy, cz, w, 0, 0, 0, s, 0, 0, 0, 1] };
}

/** 内联 geodeticToEcef(h=0),避免与 geo 模块耦合。 */
function geodeticEcef(latDeg: number, lonDeg: number): [number, number, number] {
  const A = 6378137.0;
  const F = 1 / 298.257223563;
  const E2 = F * (2 - F);
  const lat = (latDeg * Math.PI) / 180;
  const lon = (lonDeg * Math.PI) / 180;
  const N = A / Math.sqrt(1 - E2 * Math.sin(lat) ** 2);
  return [N * Math.cos(lat) * Math.cos(lon), N * Math.cos(lat) * Math.sin(lon), (N * (1 - E2)) * Math.sin(lat)];
}

/** 用内存 map 构造 reader(测试用,路径为相对根的正斜杠)。 */
function memReader(files: Record<string, unknown>): TilesetFileReader {
  return {
    readJson(rel: string): unknown {
      const f = files[rel];
      if (f === undefined) throw new Error(`测试 reader 缺少文件: ${rel}`);
      return f;
    },
  };
}

/** 构造一个 region BV(度入参,内部转弧度)。 */
function region(w: number, s: number, e: number, n: number): BoundingVolume {
  return { type: 'region', region: [w * RAD, s * RAD, e * RAD, n * RAD, 0, 100] };
}

/** node 是否在以 r 为根的子树内(含 r 本身)。 */
function containsInSubtree(r: TileNode, node: TileNode): boolean {
  const stack: TileNode[] = [r];
  while (stack.length) {
    const c = stack.pop()!;
    if (c === node) return true;
    for (const ch of c.children) stack.push(ch);
  }
  return false;
}

/** 断言切分无漏、无重叠:每个 hasContent 节点恰好落在一个 Cut Unit 子树内,且各单元根互不为祖先后代。 */
function verifyPartitionInvariant(root: TileNode, res: CutUnitBuildResult): void {
  // 1) 全树 hasContent 节点总数(独立累计),必须等于 stats 报告值。
  const allContent: TileNode[] = [];
  const collect = (n: TileNode) => {
    if (n.hasContent) allContent.push(n);
    for (const c of n.children) collect(c);
  };
  collect(root);
  expect(res.stats.contentNodeCount).toBe(allContent.length);

  // 2) 每个 hasContent 节点恰好属于一个 Cut Unit 子树(内容不丢、不重复)。
  for (const cn of allContent) {
    let hits = 0;
    for (const u of res.units) if (containsInSubtree(u.root, cn)) hits += 1;
    expect(hits).toBe(1);
  }

  // 3) 各单元根互不为祖先后代(子树不重叠)。
  for (const a of res.units) {
    for (const b of res.units) {
      if (a === b) continue;
      expect(containsInSubtree(a.root, b.root)).toBe(false);
      expect(containsInSubtree(b.root, a.root)).toBe(false);
    }
  }
}

describe('cut_unit_builder(纯结构,合成树)', () => {
  it('5 层二叉 region 树:长边每层减半,target=1000m 在 depth=4 停下 → 16 个单元', () => {
    // 纬度跨度极小(0.001°≈111m),使东西向始终是长边;经度从根 0.1°(≈11113m)起每层减半。
    // 每层东西长边:11113 / 5557 / 2778 / 1389 / 695(米,赤道)。
    const mk = (w: number, e: number, depth: number): TileNode => {
      const node: TileNode = {
        uri: `n_${depth}_${w}`,
        transform: null,
        boundingVolume: region(w, 0, e, 0.001),
        geometricError: 0,
        refine: 'REPLACE',
        hasContent: false,
        children: [],
        isExternal: false,
      };
      if (depth < 4) {
        const mid = (w + e) / 2;
        node.children = [mk(w, mid, depth + 1), mk(mid, e, depth + 1)];
      } else {
        node.hasContent = true;
        node.contentUri = 'm.b3dm';
      }
      return node;
    };
    const root = mk(0, 0.1, 0);

    const res = buildCutUnits(root, { targetMeters: 1000 });
    // d0..d3 长边 >1000 且有 children → 继续下探;d4 长边 695m <1000 → 各成 1 个单元(叶)。
    expect(res.stats.cutUnitCount).toBe(16);
    expect(res.stats.contentNodeCount).toBe(16);
    verifyPartitionInvariant(root, res);
  });

  it('单节点(有 content、无 children):不切分,产出 1 个单元', () => {
    const root: TileNode = {
      uri: 'only.json',
      transform: null,
      boundingVolume: region(118, 24, 119, 25),
      geometricError: 0,
      refine: 'REPLACE',
      hasContent: true,
      contentUri: 'm.b3dm',
      children: [],
      isExternal: false,
    };
    const res = buildCutUnits(root, { targetMeters: 100 });
    expect(res.stats.cutUnitCount).toBe(1);
    expect(res.units[0]!.root).toBe(root);
    // 无 transform → 世界变换 = 单位矩阵。
    expect(res.units[0]!.worldTransform).toEqual(identity());
  });

  it('世界变换正确累计:根带平移,单元 footprint 应随之平移', () => {
    const [cx, cy, cz] = geodeticEcef(24, 118);
    const root: TileNode = {
      uri: 'root.json',
      transform: translation(0, 0, 5000), // 沿 ECEF Z 抬升 5km
      boundingVolume: boxAt(24, 118, 200, 200),
      geometricError: 0,
      refine: 'REPLACE',
      hasContent: true,
      contentUri: 'm.b3dm',
      children: [],
      isExternal: false,
    };
    const res = buildCutUnits(root, { targetMeters: 100 });
    expect(res.stats.cutUnitCount).toBe(1);
    // 单节点不切分,worldTransform = 根自身 transform。
    expect(res.units[0]!.worldTransform).toEqual(translation(0, 0, 5000));
    // 世界变换应等于 单位矩阵 × 根 transform(顺序校验)。
    expect(res.units[0]!.worldTransform).toEqual(multiply(identity(), translation(0, 0, 5000)));
    // 校验:box 中心经世界变换后落在 footprint 内(footprint 由 8 角点经同一变换算得,中心是 8 角对称中心)。
    const [wx, wy, wz] = applyToPoint(res.units[0]!.worldTransform, [cx, cy, cz]);
    const c = ecefToGeodetic(wx, wy, wz);
    const fp = res.units[0]!.footprint;
    expect(c.lat).toBeGreaterThanOrEqual(fp.minLat);
    expect(c.lat).toBeLessThanOrEqual(fp.maxLat);
    expect(c.lon).toBeGreaterThanOrEqual(fp.minLon);
    expect(c.lon).toBeLessThanOrEqual(fp.maxLon);
  });

  it('内容节点不丢:全树 content == sum(各单元子树 content)', () => {
    // root(content)→ 2 个 mid(无 content)→ 各 2 个 leaf(content)。全树 5 个 content。
    const leaf = (uri: string, off: number): TileNode => ({
      uri, transform: null, boundingVolume: region(118 + off, 24, 118.01 + off, 24.01),
      geometricError: 0, refine: 'REPLACE', hasContent: true, contentUri: 'x.b3dm', children: [], isExternal: false,
    });
    const mid = (uri: string, a: TileNode, b: TileNode): TileNode => ({
      uri, transform: null, boundingVolume: region(118, 24, 118.02, 24.01),
      geometricError: 0, refine: 'REPLACE', hasContent: false, children: [a, b], isExternal: false,
    });
    const root: TileNode = {
      uri: 'root.json', transform: null, boundingVolume: region(118, 24, 118.1, 24.1),
      geometricError: 0, refine: 'REPLACE', hasContent: true, contentUri: 'r.b3dm',
      children: [mid('m1', leaf('l1', 0.001), leaf('l2', 0.002)), mid('m2', leaf('l3', 0.003), leaf('l4', 0.004))],
      isExternal: false,
    };
    const res = buildCutUnits(root, { targetMeters: 10000000 }); // 极大 target → 全树 1 个单元
    expect(res.stats.cutUnitCount).toBe(1);
    expect(res.stats.contentNodeCount).toBe(5); // root 1 + 4 叶
    verifyPartitionInvariant(root, res);
  });

  it('带 content 又有 children 的节点:不下探,作为单元根整棵保留(粗 LOD 内容不丢)', () => {
    // root 自身 hasContent(是其子节点的粗 LOD),长边 ~11113m > target=100。
    // 若无 !hasContent 保护,root 会被下探为 2 个 leaf 单元,root 自身 content 丢失。
    // 修复后:root 作为单个 Cut Unit 根,3 个 content 全部保留。
    const leaf = (uri: string, off: number): TileNode => ({
      uri, transform: null, boundingVolume: region(118 + off, 24, 118.01 + off, 24.01),
      geometricError: 0, refine: 'REPLACE', hasContent: true, contentUri: 'x.b3dm', children: [], isExternal: false,
    });
    const root: TileNode = {
      uri: 'root.json', transform: null, boundingVolume: region(118, 24, 118.1, 24.1),
      geometricError: 0, refine: 'REPLACE', hasContent: true, contentUri: 'r.b3dm',
      children: [leaf('l1', 0.02), leaf('l2', 0.03)], isExternal: false,
    };
    const res = buildCutUnits(root, { targetMeters: 100 });
    // 尽管 root 长边远大于 100m,因 root.hasContent → 不下探,全树 1 个单元。
    expect(res.stats.cutUnitCount).toBe(1);
    expect(res.units[0]!.root).toBe(root);
    // root(1)+ 2 leaf(2)= 3,粗 LOD 内容不丢。
    expect(res.stats.contentNodeCount).toBe(3);
    verifyPartitionInvariant(root, res);
  });

  it('external 引用节点:引用侧无 transform,单元根世界变换为单位矩阵', () => {
    const files: Record<string, unknown> = {
      'tileset.json': {
        root: {
          boundingVolume: { region: [118 * RAD, 24 * RAD, 118.2 * RAD, 24.2 * RAD, 0, 100] },
          geometricError: 100,
          content: { uri: 'Sub/tileset.json' }, // external 引用
        },
      },
      'Sub/tileset.json': {
        root: {
          boundingVolume: { region: [118 * RAD, 24 * RAD, 118.1 * RAD, 24.1 * RAD, 0, 100] },
          geometricError: 10,
          transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 100, 200, 300, 1],
          content: { uri: 'model.b3dm' },
        },
      },
    };
    const { root } = parseDataset('/unused', { reader: memReader(files) });
    const res = buildCutUnits(root, { targetMeters: 10000000 }); // 极大 → 全树 1 个单元
    expect(res.stats.cutUnitCount).toBe(1);
    expect(res.units[0]!.root).toBe(root);
    expect(res.units[0]!.root.isExternal).toBe(true); // 引用节点本身为单元根
    // 单元根(引用节点)无 transform → 世界变换为单位矩阵(被引用 block root 的 transform 在其子节点上,不影响根)。
    expect(res.units[0]!.worldTransform).toEqual(identity());
    expect(res.stats.externalRootCount).toBe(1);
    expect(res.stats.contentNodeCount).toBe(1); // 被引用 block root 的 b3dm
  });
});

// ---- 真实数据回归:片状数据集(五缘湾 + 湖里分局) ----
// 用片状(近似面状)数据而非同安大桥(带状),更接近园区/片区任务场景。
const WUYUAN = '/Users/yehong/Downloads/terra_b3dms';                  // 23 块,5160 content
const HULI = '/Users/yehong/Downloads/湖里分局/download/terra_b3dms';    // 4 块,1352 content

describe.skipIf(!fs.existsSync(WUYUAN))('cut_unit_builder(真实数据:五缘湾,片状)', () => {
  it('切分:无漏、无重叠、内容全保留;粒度受 d2 block-root content 限制', () => {
    const { root } = parseDataset(WUYUAN);
    const at100 = buildCutUnits(root, { targetMeters: 100 });
    const at200 = buildCutUnits(root, { targetMeters: 200 });

    // 核心正确性:两个尺度下内容都不丢、不重叠。
    verifyPartitionInvariant(root, at100);
    verifyPartitionInvariant(root, at200);

    // 内容全保留:5160 个 hasContent 节点一个不丢(显式锁死,防数据/实现回归)。
    expect(at100.stats.contentNodeCount).toBe(5160);
    expect(at200.stats.contentNodeCount).toBe(5160);

    // 真实数据事实:content 挂在 d2 block root(22/23 带 content)及更深层级,
    // "带 content 节点不下探"规则把切分粒度卡在 block 层 → 各 target 都是 23 个单元
    // (= 顶层块数),单元数不随 target 变化。这是数据属性(对应文档风险 #1「原始粒度」),
    // 非实现错误:要更细须对原始数据重新细粒度切片,而非在现有树上硬切。
    expect(at100.stats.cutUnitCount).toBe(23);
    expect(at200.stats.cutUnitCount).toBe(23);

    // block root(d2)带 transform → 至少存在非单位世界变换的单元。
    const hasNonIdentity = at100.units.some((u) => !isIdentity(u.worldTransform));
    expect(hasNonIdentity).toBe(true);
  });
});

describe.skipIf(!fs.existsSync(HULI))('cut_unit_builder(真实数据:湖里分局,片状)', () => {
  it('切分:无漏、无重叠、内容全保留;粒度受 d2 block-root content 限制', () => {
    const { root } = parseDataset(HULI);
    const at100 = buildCutUnits(root, { targetMeters: 100 });
    const at200 = buildCutUnits(root, { targetMeters: 200 });

    verifyPartitionInvariant(root, at100);
    verifyPartitionInvariant(root, at200);

    // 内容全保留:1352 个 hasContent 节点一个不丢。
    expect(at100.stats.contentNodeCount).toBe(1352);
    expect(at200.stats.contentNodeCount).toBe(1352);

    // 4 块,content 在 d2(4/4 带)→ 各 target 恒 4 单元(= 顶层块数)。
    expect(at100.stats.cutUnitCount).toBe(4);
    expect(at200.stats.cutUnitCount).toBe(4);

    const hasNonIdentity = at100.units.some((u) => !isIdentity(u.worldTransform));
    expect(hasNonIdentity).toBe(true);
  });
});

/** 判断一个 Mat4 是否为单位矩阵。 */
function isIdentity(m: Mat4): boolean {
  const I = identity();
  for (let i = 0; i < 16; i++) if (m[i]! !== I[i]) return false;
  return true;
}

describe('cut_unit_builder(细粒度 allowContentSplit)', () => {
  /** root → midA/midB(无 content)→ blockA/blockB(带粗 LOD content)→ 各 2 个 leaf(带 content)。 */
  function buildCoarseTree(): TileNode {
    const leaf = (uri: string, off: number): TileNode => ({
      uri, transform: null, boundingVolume: region(118 + off, 24, 118.05 + off, 24.01),
      geometricError: 0, refine: 'REPLACE', hasContent: true, contentUri: 'x.b3dm', children: [], isExternal: false,
    });
    const block = (uri: string, off: number, a: TileNode, b: TileNode): TileNode => ({
      uri, transform: null, boundingVolume: region(118 + off, 24, 118.1 + off, 24.01),
      geometricError: 0, refine: 'REPLACE', hasContent: true, contentUri: 'coarse.b3dm', children: [a, b], isExternal: false,
    });
    const mid = (uri: string, b: TileNode): TileNode => ({
      uri, transform: null, boundingVolume: region(118, 24, 118.2, 24.01),
      geometricError: 0, refine: 'REPLACE', hasContent: false, children: [b], isExternal: false,
    });
    return {
      uri: 'root.json', transform: null, boundingVolume: region(118, 24, 118.2, 24.1),
      geometricError: 0, refine: 'REPLACE', hasContent: false,
      children: [
        mid('midA', block('blockA', 0, leaf('leafA1', 0), leaf('leafA2', 0.05))),
        mid('midB', block('blockB', 0.1, leaf('leafB1', 0.1), leaf('leafB2', 0.15))),
      ],
      isExternal: false,
    };
  }

  it('默认模式:带粗 LOD 的 block 整棵保留(内容不丢)', () => {
    const root = buildCoarseTree();
    const res = buildCutUnits(root, { targetMeters: 100 });
    expect(res.stats.cutUnitCount).toBe(2); // blockA / blockB
    expect(res.stats.contentNodeCount).toBe(6); // 2 粗 content + 4 叶
    verifyPartitionInvariant(root, res);
  });

  it('细粒度模式:跨过粗 LOD 下探到子块,粗 content 被有意丢弃', () => {
    const root = buildCoarseTree();
    const res = buildCutUnits(root, { targetMeters: 100, allowContentSplit: true });
    expect(res.stats.cutUnitCount).toBe(4); // leafA1/A2/B1/B2
    expect(res.stats.contentNodeCount).toBe(4); // 粗 LOD(blockA/B)content 不在任何单元
    const uris = res.units.map((u) => u.root.uri);
    expect(uris).toContain('leafA1');
    expect(uris).toContain('leafA2');
    expect(uris).toContain('leafB1');
    expect(uris).toContain('leafB2');
    // 单元根互不为祖先后代(子树不重叠)。
    for (const a of res.units) {
      for (const b of res.units) {
        if (a === b) continue;
        expect(containsInSubtree(a.root, b.root)).toBe(false);
        expect(containsInSubtree(b.root, a.root)).toBe(false);
      }
    }
  });
});

describe.skipIf(!fs.existsSync(WUYUAN))('cut_unit_builder(真实数据:五缘湾,细粒度)', () => {
  it('allowContentSplit=true:单元数远超块数,粗 LOD 被丢弃,子树不重叠', () => {
    const { root } = parseDataset(WUYUAN);
    const fine = buildCutUnits(root, { targetMeters: 100, allowContentSplit: true });
    // 远多于默认模式的 23 个块级单元(细到 L17/L18 级)。
    expect(fine.stats.cutUnitCount).toBeGreaterThan(100);
    // 粗 LOD 被丢弃:单元内 content 数 < 全树 content 数(默认模式 = 5160)。
    expect(fine.stats.contentNodeCount).toBeLessThan(5160);
    // 单元根互不为祖先后代(子树不重叠,各单元可独立引用)。
    for (const a of fine.units) {
      for (const b of fine.units) {
        if (a === b) continue;
        expect(containsInSubtree(a.root, b.root)).toBe(false);
        expect(containsInSubtree(b.root, a.root)).toBe(false);
      }
    }
    // 默认模式行为不变(兼容)。
    const def = buildCutUnits(root, { targetMeters: 100 });
    expect(def.stats.cutUnitCount).toBe(23);
  });
});

describe('cut_unit_builder(最深叶子 buildDeepestLeafUnits)', () => {
  it('只取最深 content 叶子,不做 LOD 层级(带 content 的中间粗 LOD 节点被丢弃)', () => {
    const leaf = (uri: string, off: number): TileNode => ({
      uri, transform: null, boundingVolume: region(118 + off, 24, 118.01 + off, 24.01),
      geometricError: 0, refine: 'REPLACE', hasContent: true, contentUri: 'x.b3dm', children: [], isExternal: false,
    });
    const root: TileNode = {
      uri: 'root.json', transform: null, boundingVolume: region(118, 24, 118.1, 24.1),
      geometricError: 100, refine: 'REPLACE', hasContent: true, contentUri: 'coarse.b3dm',
      children: [leaf('l1', 0.02), leaf('l2', 0.03)], isExternal: false,
    };
    const units = buildDeepestLeafUnits(root);
    // 仅 2 个最深叶子;root 自身 content(粗 LOD)不属于任何单元(用户决策:不做 LOD 层级)。
    expect(units).toHaveLength(2);
    for (const u of units) {
      expect(u.root.hasContent).toBe(true);
      expect(u.root.children).toHaveLength(0);
      // 叶子内联定义在 uri 所在文件(dirname='.')→ contentFileRel = contentUri。
      expect(u.contentFileRel).toBe('x.b3dm');
      expect(u.footprint.minLon).toBeLessThan(u.footprint.maxLon);
      expect(u.footprint.minLat).toBeLessThan(u.footprint.maxLat);
    }
    // 无 transform → 世界变换 = 单位矩阵。
    expect(units[0]!.worldTransform).toEqual(identity());
  });

  it('contentFileRel = dirname(叶子所属文件) + contentUri;世界变换按祖先累计', () => {
    const leaf: TileNode = {
      uri: 'Blocks/BlockX_L17.json', transform: null,
      boundingVolume: region(118, 24, 118.05, 24.05),
      geometricError: 0, refine: 'REPLACE', hasContent: true, contentUri: 'L18.b3dm',
      children: [], isExternal: false,
    };
    const mid: TileNode = {
      uri: 'Blocks/BlockX_L17.json', transform: translation(0, 0, 100),
      boundingVolume: region(118, 24, 118.1, 24.1),
      geometricError: 0, refine: 'REPLACE', hasContent: false, children: [leaf], isExternal: false,
    };
    const root: TileNode = {
      uri: 'tileset.json', transform: translation(0, 0, 5000),
      boundingVolume: region(118, 24, 118.2, 24.2),
      geometricError: 0, refine: 'REPLACE', hasContent: false, children: [mid], isExternal: false,
    };
    const units = buildDeepestLeafUnits(root);
    expect(units).toHaveLength(1);
    const u = units[0]!;
    expect(u.contentFileRel).toBe('Blocks/L18.b3dm');
    // 世界变换 = 根平移 × mid 平移(两层累计,叶子自身无 transform)。
    expect(u.worldTransform).toEqual(multiply(translation(0, 0, 5000), translation(0, 0, 100)));
  });
});

describe.skipIf(!fs.existsSync(WUYUAN))('cut_unit_builder(真实数据:五缘湾,最深叶子)', () => {
  it('最深叶子总数与 ge 分布符合数据事实;contentFileRel 均能在磁盘解析', () => {
    const { root } = parseDataset(WUYUAN);
    const units = buildDeepestLeafUnits(root);
    // 数据事实:2583 个最深 content 叶子,ge 全在 0.01~0.042。
    expect(units).toHaveLength(2583);
    const ges = units.map((u) => u.root.geometricError);
    expect(Math.min(...ges)).toBeGreaterThanOrEqual(0.01);
    expect(Math.max(...ges)).toBeLessThanOrEqual(0.05);
    // 每个叶子 contentFileRel 在磁盘上都有真实 b3dm(Resource Resolver 不 404)。
    for (const u of units) {
      expect(u.contentFileRel).toBeDefined();
      expect(fs.existsSync(WUYUAN + '/' + u.contentFileRel)).toBe(true);
    }
    // contentFileRel 唯一(每叶一个 b3dm,作服务端唯一 id)。
    expect(new Set(units.map((u) => u.contentFileRel)).size).toBe(units.length);
  });
});
