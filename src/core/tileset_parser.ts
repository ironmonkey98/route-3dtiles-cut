/**
 * tileset_parser —— 读取显式 3D Tiles(含 External Tileset),展开为统一的 TileNode 树。
 *
 * 职责(文档第 14 节):读取 Tileset、External Tileset、版本、节点与 content 信息。
 * 本模块只做「读取 + 建模」,不做 Cut Unit 切分、不计算累计世界变换(留给
 * transform_resolver / cut_unit_builder),以保持职责单一、便于独立测试。
 *
 * 关键建模约定:
 * - 显式 Tileset 的 `content.uri` 指向 `.json` 时视为 **External Tileset 引用**,
 *   parser 递归加载并展开,把被引用 tileset 的 root 挂为该引用节点的 child。
 * - 引用节点保留自身 `boundingVolume` / `geometricError`(dataset 层面的粗界),
 *   `isExternal = true`,并记录 `contentUri`(指向 tileset.json)。被引用 root 的
 *   transform 保留在其 child 节点上。二者都完整保留,交由 cut_unit_builder 决定
 *   如何组装 Cut Unit(引用侧的粗界 box + external 侧的 transform + 子树)。
 * - 资源路径以 **相对 dataset 根目录** 归一(正斜杠),供后续 Resource Resolver
 *   生成稳定 URL,避免直接拼接多层 `../`。
 * - 检测到 `implicitTiling` / `subtree` 时仅**标记** `meta.isImplicit`,
 *   不动态改写 `.subtree` availability(第一版约束)。
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { BoundingVolume, Mat4, TileNode } from './types';

/** 从 dataset 根目录读取单个 JSON 文件(相对路径,正斜杠)。 */
export interface TilesetFileReader {
  readJson(relFromRoot: string): unknown;
}

/** dataset 级探查统计(对应文档阶段 1 的数据结构报告)。 */
export interface DatasetMeta {
  /** `asset.version`(原始数据声明的 3D Tiles 版本)。 */
  version: string;
  /** 原始 `asset` 对象原样保留(含 gltfUpAxis 等,route tileset 需沿用,防轴序错误)。 */
  asset: Record<string, unknown>;
  /** 是否检测到 Implicit Tiling(仅标记,第一版不处理)。 */
  isImplicit: boolean;
  /** 解析到的 tileset.json 文件数(含 external,不含根则视实现而定,含根)。 */
  tilesetFileCount: number;
  /** 叶子 content 资源数(b3dm / glb 等,非 .json)。 */
  contentFileCount: number;
  /** 展开后的 tile 节点总数。 */
  tileCount: number;
  /** 树最大深度(根为 0)。 */
  maxDepth: number;
  /** 带 transform 的节点数。 */
  nodeWithTransformCount: number;
  /** boundingVolume 类型分布。 */
  bvTypeCounts: { region: number; box: number; sphere: number };
  /** External Tileset 引用节点数。 */
  externalRefCount: number;
}

/** parser 输出:完全展开的 TileNode 树 + 探查统计。 */
export interface ParsedDataset {
  root: TileNode;
  meta: DatasetMeta;
}

export interface ParseOptions {
  /** 根 tileset 文件名,默认 "tileset.json"。 */
  rootFile?: string;
  /** 注入读取器(测试 / 非 fs 场景);缺省用 node:fs 从 rootDir 读取。 */
  reader?: TilesetFileReader;
}

/** 基于 node:fs 的默认读取器。 */
function fsReader(rootDir: string): TilesetFileReader {
  return {
    readJson(relFromRoot: string): unknown {
      const p = path.join(rootDir, relFromRoot);
      return JSON.parse(fs.readFileSync(p, 'utf-8'));
    },
  };
}

/** 相对路径归一:join + 去前导 "./"(正斜杠)。 */
function resolveRel(baseDir: string, uri: string): string {
  const j = path.posix.normalize(path.posix.join(baseDir, uri));
  return j.replace(/^\.\//, '');
}

/** 解析 transform 数组(16 数)为 Mat4;缺失返回 null。 */
function parseTransform(raw: unknown): Mat4 | null {
  if (Array.isArray(raw) && raw.length === 16) {
    return raw as unknown as Mat4;
  }
  return null;
}

/** 解析 boundingVolume 三种形式。 */
function parseBoundingVolume(raw: Record<string, unknown>): BoundingVolume {
  if (Array.isArray(raw.region)) {
    return { type: 'region', region: raw.region as unknown as [number, number, number, number, number, number] };
  }
  if (Array.isArray(raw.box)) {
    return {
      type: 'box',
      box: raw.box as unknown as [
        number, number, number,
        number, number, number,
        number, number, number,
        number, number, number,
      ],
    };
  }
  if (Array.isArray(raw.sphere)) {
    return { type: 'sphere', sphere: raw.sphere as unknown as [number, number, number, number] };
  }
  throw new Error(`boundingVolume 缺少 region/box/sphere: ${JSON.stringify(raw)}`);
}

interface ParseCtx {
  reader: TilesetFileReader;
  stats: DatasetMeta;
}

function parseNode(ctx: ParseCtx, raw: Record<string, unknown>, baseDir: string, fileUri: string, depth: number): TileNode {
  ctx.stats.tileCount += 1;
  if (depth > ctx.stats.maxDepth) ctx.stats.maxDepth = depth;

  const transform = parseTransform(raw.transform);
  if (transform) ctx.stats.nodeWithTransformCount += 1;
  if (raw.implicitTiling !== undefined || raw.subtree !== undefined) ctx.stats.isImplicit = true;

  const content = raw.content as { uri?: string } | undefined;
  const contentUri = content && typeof content.uri === 'string' ? content.uri : undefined;
  const childrenRaw: unknown[] = Array.isArray(raw.children) ? raw.children : [];

  let hasContent = false;
  let isExternal = false;
  const children: TileNode[] = [];

  if (contentUri !== undefined && /\.json$/i.test(contentUri)) {
    // External Tileset 引用:递归加载并展开,被引用 root 成为本节点唯一 child。
    isExternal = true;
    ctx.stats.externalRefCount += 1;
    const extFile = resolveRel(baseDir, contentUri);
    const extRaw = ctx.reader.readJson(extFile) as Record<string, unknown>;
    if (extRaw.root === undefined) {
      throw new Error(`External tileset 缺少 root: ${extFile}`);
    }
    ctx.stats.tilesetFileCount += 1;
    const extBase = path.posix.dirname(extFile);
    children.push(parseNode(ctx, extRaw.root as Record<string, unknown>, extBase, extFile, depth + 1));
  } else {
    if (contentUri !== undefined) {
      hasContent = true;
      ctx.stats.contentFileCount += 1;
    }
    for (const c of childrenRaw) {
      children.push(parseNode(ctx, c as Record<string, unknown>, baseDir, fileUri, depth + 1));
    }
  }

  return {
    uri: fileUri,
    transform,
    boundingVolume: parseBoundingVolume(raw.boundingVolume as Record<string, unknown>),
    geometricError: typeof raw.geometricError === 'number' ? raw.geometricError : 0,
    refine: raw.refine === 'ADD' ? 'ADD' : 'REPLACE',
    hasContent,
    contentUri,
    children,
    isExternal,
  };
}

/**
 * 解析一个完整 dataset(根 tileset + 递归展开的 External Tileset)。
 * @param rootDir dataset 根目录(含根 tileset.json)
 * @param opts 可选根文件名 / 注入读取器
 */
export function parseDataset(rootDir: string, opts: ParseOptions = {}): ParsedDataset {
  const reader = opts.reader ?? fsReader(rootDir);
  const rootFile = opts.rootFile ?? 'tileset.json';
  const rootRaw = reader.readJson(rootFile) as Record<string, unknown>;
  if (rootRaw.root === undefined) {
    throw new Error(`根 tileset 缺少 root: ${rootFile}`);
  }

  const meta: DatasetMeta = {
    version: (rootRaw.asset as { version?: string } | undefined)?.version ?? '',
    asset: (rootRaw.asset as Record<string, unknown> | undefined) ?? {},
    isImplicit: false,
    tilesetFileCount: 1, // 根
    contentFileCount: 0,
    tileCount: 0,
    maxDepth: 0,
    nodeWithTransformCount: 0,
    bvTypeCounts: { region: 0, box: 0, sphere: 0 },
    externalRefCount: 0,
  };

  const ctx: ParseCtx = { reader, stats: meta };
  const root = parseNode(ctx, rootRaw.root as Record<string, unknown>, '', rootFile, 0);
  countBvTypes(root, meta.bvTypeCounts);

  return { root, meta };
}

/** 递归累计 boundingVolume 类型分布(展开后的整棵树)。 */
function countBvTypes(node: TileNode, acc: DatasetMeta['bvTypeCounts']): void {
  acc[node.boundingVolume.type] += 1;
  for (const c of node.children) countBvTypes(c, acc);
}
