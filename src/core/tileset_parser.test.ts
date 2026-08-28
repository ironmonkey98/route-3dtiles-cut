import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import { parseDataset, type TilesetFileReader } from './tileset_parser';

/**
 * tileset_parser 测试。
 * - 纯结构用例:注入 reader,不依赖磁盘,锁定 external 展开 / BV / transform 建模。
 * - 真实数据回归:同安大桥(本地存在则跑),验证结构探查报告合理。
 */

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

const RAD = Math.PI / 180;

/** 一个最小 box BV(中心在 ECEF 原点附近,半轴 1m)。 */
function box(i: number): Record<string, unknown> {
  return { boundingVolume: { box: [i, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1] }, geometricError: 10 };
}

describe('tileset_parser(内存 reader,纯结构)', () => {
  it('外部引用展开:content.uri 指向 .json 时递归加载并挂为 child', () => {
    const files: Record<string, unknown> = {
      'tileset.json': {
        asset: { version: '1.1' },
        root: {
          ...box(0),
          geometricError: 100,
          content: { uri: 'Sub/tileset.json' },
        },
      },
      'Sub/tileset.json': {
        root: {
          ...box(1),
          geometricError: 10,
          transform: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 100, 200, 300, 1],
          content: { uri: 'model.b3dm' },
        },
      },
    };
    const { root, meta } = parseDataset('/unused', { reader: memReader(files) });

    // 引用节点:isExternal,保留自身 BV/GE,自身无 content(指向 json)。
    expect(root.isExternal).toBe(true);
    expect(root.hasContent).toBe(false);
    expect(root.contentUri).toBe('Sub/tileset.json');
    expect(root.children).toHaveLength(1);

    // 被引用 root:带 transform + b3dm content,成为唯一 child。
    const child = root.children[0]!;
    expect(child.transform).not.toBeNull();
    expect(child.hasContent).toBe(true);
    expect(child.contentUri).toBe('model.b3dm');
    expect(child.isExternal).toBe(false);

    // 统计:2 个 tileset 文件(根 + Sub)、1 个 content、2 个节点、1 个 external ref。
    expect(meta.tilesetFileCount).toBe(2);
    expect(meta.contentFileCount).toBe(1);
    expect(meta.tileCount).toBe(2);
    expect(meta.externalRefCount).toBe(1);
    expect(meta.maxDepth).toBe(1);
    expect(meta.nodeWithTransformCount).toBe(1);
    expect(meta.version).toBe('1.1');
  });

  it('无外部引用:普通 children 递归,content 计入 contentFileCount', () => {
    const files: Record<string, unknown> = {
      'tileset.json': {
        root: {
          ...box(0),
          geometricError: 100,
          children: [
            { ...box(1), geometricError: 10, content: { uri: 'a.b3dm' } },
            { ...box(2), geometricError: 10, content: { uri: 'b.b3dm' } },
          ],
        },
      },
    };
    const { root, meta } = parseDataset('/unused', { reader: memReader(files) });
    expect(root.isExternal).toBe(false);
    expect(root.children).toHaveLength(2);
    expect(meta.tileCount).toBe(3);
    expect(meta.contentFileCount).toBe(2);
    expect(meta.externalRefCount).toBe(0);
    expect(meta.bvTypeCounts.box).toBe(3);
    expect(meta.maxDepth).toBe(1);
  });

  it('region / sphere BV 正确建模,refine 默认 REPLACE', () => {
    const files: Record<string, unknown> = {
      'tileset.json': {
        root: {
          boundingVolume: { region: [118 * RAD, 24 * RAD, 118.1 * RAD, 24.1 * RAD, 0, 100] },
          geometricError: 50,
          refine: 'ADD',
          children: [
            { boundingVolume: { sphere: [0, 0, 0, 5] }, geometricError: 5 },
          ],
        },
      },
    };
    const { root, meta } = parseDataset('/unused', { reader: memReader(files) });
    expect(root.boundingVolume.type).toBe('region');
    expect(root.refine).toBe('ADD');
    expect(root.children[0]!.boundingVolume.type).toBe('sphere');
    expect(root.children[0]!.refine).toBe('REPLACE'); // 缺省
    expect(meta.bvTypeCounts.region).toBe(1);
    expect(meta.bvTypeCounts.sphere).toBe(1);
  });

  it('检测到 implicitTiling 时标记 isImplicit(不展开、不报错)', () => {
    const files: Record<string, unknown> = {
      'tileset.json': {
        asset: { version: '1.1' },
        root: {
          ...box(0),
          implicitTiling: { subtreeUri: 'subtrees/{level}/{x}/{y}.subtree' },
          geometricError: 10,
        },
      },
    };
    const { meta } = parseDataset('/unused', { reader: memReader(files) });
    expect(meta.isImplicit).toBe(true);
    expect(meta.version).toBe('1.1');
  });

  it('根 tileset 缺少 root 时抛错', () => {
    const files: Record<string, unknown> = { 'tileset.json': { asset: { version: '1.1' } } };
    expect(() => parseDataset('/unused', { reader: memReader(files) })).toThrow(/缺少 root/);
  });
});

// ---- 真实数据回归:同安大桥 ----
const ROOT = '/Users/yehong/同安大桥跨海段模型文件20260709/terra_b3dms';

describe.skipIf(!fs.existsSync(ROOT))('tileset_parser(真实数据:同安大桥)', () => {
  it('解析完整 dataset,结构探查报告合理', () => {
    const { root, meta } = parseDataset(ROOT);

    // 根:无 transform、无 content、10 个 external 引用 child。
    expect(root.transform).toBeNull();
    expect(root.hasContent).toBe(false);
    expect(root.children).toHaveLength(10);
    expect(root.children.every((c) => c.isExternal)).toBe(true);

    // 统计量级(3297 b3dm、173 json,含根则 tileset 文件数 ~173)。
    expect(meta.tilesetFileCount).toBeGreaterThan(100);
    expect(meta.contentFileCount).toBeGreaterThan(3000);
    expect(meta.externalRefCount).toBeGreaterThanOrEqual(10);
    expect(meta.maxDepth).toBeGreaterThan(10);
    // box 为主(倾斜摄影),region/sphere 允许出现但 box 占多数。
    expect(meta.bvTypeCounts.box).toBeGreaterThan(meta.bvTypeCounts.region);
    // 第一版数据无 implicit tiling。
    expect(meta.isImplicit).toBe(false);
  });

  it('每个 block 引用节点展开后,被引用 root 带 transform(累计变换来源)', () => {
    const { root } = parseDataset(ROOT);
    // 抽样:第一个 external child 的被引用 root 应有 transform。
    const ext = root.children[0]!;
    expect(ext.isExternal).toBe(true);
    expect(ext.contentUri).toMatch(/tileset\.json$/);
    const blockRoot = ext.children[0]!;
    expect(blockRoot.transform).not.toBeNull();
  });
});
