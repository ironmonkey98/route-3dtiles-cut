/**
 * cut_unit_builder —— 把展开后的 TileNode 树按目标尺度切分为可独立引用的 Cut Unit。
 *
 * 职责(文档第 5 节 / 阶段 2):
 * - Cut Unit 是一棵"可独立引用、并完整保留内部 HLOD 关系"的局部子树,是第一阶段最小选择单元。
 * - 绝不摘取单个叶 tile(会破坏 transform / BV / LOD / HLOD 关系),只以完整子树为单元。
 * - 切分必须**覆盖整棵树的内容**(无漏、无重叠):各 Cut Unit 根互不为祖先后代
 *   (子树不重叠),且每个 hasContent 节点恰好落在一个 Cut Unit 子树内(内容不丢)。
 *   被下探的中间分支节点**必须无 content**,故不归属任何 Cut Unit,属预期
 *   (它们只是纯结构层;带 content 的节点会作为单元根保留,见下)。
 * - **最深叶子模式例外**(buildDeepestLeafUnits,用户决策):直接摘最深 content 叶子、
 *   不保留 HLOD 子树。见该函数注释——Cesium 对叶子无条件渲染,摘叶在此模式下
 *   位置仍正确,但 LOD 层级不保留,属于对上方「禁止摘叶」约束的明确偏离。
 *
 * 切分策略(自顶向下贪心,纯按尺度,不区分 BV 类型、不特判 external):
 *   从 root 开始,若某节点 footprint(经世界变换的保守 2D 范围)长边 > 目标尺度,
 *   它有 children,且**自身无 content**,则继续下探其 children;否则该节点作为一个
 *   Cut Unit 根停止。
 *
 *   **默认(allowContentSplit=false)**:带 content 的节点绝不作为结构层下探
 *   (即便它还有 children、长边超目标)。这类"父级 content + 子节点"节点的 content
 *   是其子节点集合的粗 LOD,若只取子节点丢弃该节点,粗 LOD 内容即丢失,违反"无漏"。
 *   故它必须作为 Cut Unit 根整棵保留。由此保证:每个 hasContent 节点恰好落在一个
 *   Cut Unit 子树内(内容不丢、不重复);非叶 Cut Unit 长边 ≤ 目标尺度;叶子(无法再分)
 *   按原样保留。
 *
 *   **细粒度(allowContentSplit=true)**:允许带 content 的节点继续下探,只要长边超目标
 *   且有 children。目的:跨过"整块粗 LOD 层"(如倾斜摄影 ContextCapture 数据中
 *   L13/L14/L15 覆盖同一整块的粗 b3dm),把 Cut Unit 切到**空间细分子块**(L16 及更深)。
 *   代价:被下探节点的粗 LOD content 不再归属任何 Cut Unit(有意丢弃——这正是
 *   "命中走廊时避免加载整个块低精度模型"的目标)。注意此模式下**内容不丢不变量不再
 *   成立**(粗 LOD 层被丢弃),只有未被下探的节点内容仍恰好各落在一个 Cut Unit 内。
 *
 *   两种模式下,子树内部 transform / refine / content / HLOD 全部保持不变。
 *
 * 每个 Cut Unit 记录:
 * - worldTransform:该根节点相对数据集全局坐标系的**累计变换**(resolveTree 计算;
 *   external 边界上 = 引用节点世界 × 被引用 root 局部,正确累计)。
 * - footprint:resolveFootprint(node.bv, worldTransform),保守 2D 范围(十进制度)。
 * - estimatedBytes:第一版无资源大小来源,置 0;阶段 5 再补估算。
 *
 * 关于 Cut Unit 根落在 external 引用节点(d1)还是被引用 block root(d2):
 * 本模块**统一按尺度规则**决定,不特判。同安大桥 d0/d1 无 transform,故 d2 block root
 * 的世界变换即其自身 transform。tileset_generator 阶段再决定 isExternal 根如何产出
 * Tileset-of-Tilesets(可能折叠 external 引用),此处不预优化(YAGNI)。
 */

import { resolveTree } from './transform_resolver';
import { resolveFootprint, type LonLatBox } from './bounding_volume_resolver';
import type { CutUnit, TileNode } from './types';

/** 1° 纬度 ≈ 111132 米;1° 经度 ≈ 111132·cos(lat) 米(度直接乘,不再乘 π/180)。 */
const METERS_PER_DEGREE_LAT = 111132;

/**
 * 一个经纬度范围(度)的"长边"(米),取南北 / 东西中较大者。
 * 仅用于按尺度判断子树是否还要继续切分(决策量,非精度地理计算)。
 */
function footprintLongSideMeters(fp: LonLatBox): number {
  const meanLatRad = ((fp.minLat + fp.maxLat) / 2) * (Math.PI / 180);
  const northSouth = (fp.maxLat - fp.minLat) * METERS_PER_DEGREE_LAT;
  const eastWest = (fp.maxLon - fp.minLon) * METERS_PER_DEGREE_LAT * Math.cos(meanLatRad);
  return Math.max(northSouth, eastWest);
}

export interface BuildOptions {
  /** 目标 Cut Unit 尺度(米):子树 footprint 长边超过它且仍有 children 时继续下探。 */
  targetMeters: number;
  /**
   * 细粒度模式(默认 false,保持"带 content 节点不做结构层"的传统语义,内容不丢)。
   * 为 true 时允许带 content 节点下探(丢弃其粗 LOD content),把 Cut Unit 切到空间
   * 细分子块——用于"整块粗 LOD + 空间细分"结构的倾斜摄影数据,避免命中走廊时
   * 加载整个块的低精度模型。代价见模块头注释:粗 LOD 层被有意丢弃。
   */
  allowContentSplit?: boolean;
}

export interface CutUnitBuildResult {
  units: CutUnit[];
  stats: {
    cutUnitCount: number;
    /** 根为 external 引用节点(isExternal)的 Cut Unit 数。 */
    externalRootCount: number;
    /** 所有 Cut Unit 子树内 hasContent 节点总数(用于校验切分未丢内容)。 */
    contentNodeCount: number;
  };
}

/** 统计以 node 为根的整棵子树内 hasContent 节点数。 */
function countContent(node: TileNode): number {
  let n = node.hasContent ? 1 : 0;
  for (const c of node.children) n += countContent(c);
  return n;
}

/**
 * 把整棵树切分为 Cut Unit。
 * @param root parseDataset 得到的根 TileNode(已展开 external 引用)。
 * @param opts 目标尺度(米)。
 */
export function buildCutUnits(root: TileNode, opts: BuildOptions): CutUnitBuildResult {
  const target = opts.targetMeters;
  const worldOf = resolveTree(root);

  const units: CutUnit[] = [];
  const stack: TileNode[] = [root];

  while (stack.length) {
    const node = stack.pop()!;
    const world = worldOf.get(node)!;
    const footprint = resolveFootprint(node.boundingVolume, world);
    const longSide = footprintLongSideMeters(footprint);

    const shouldSplit =
      node.children.length > 0 &&
      (opts.allowContentSplit || !node.hasContent) &&
      longSide > target;
    if (shouldSplit) {
      for (const c of node.children) stack.push(c);
    } else {
      units.push({
        root: node,
        worldTransform: world,
        footprint,
        estimatedBytes: 0,
      });
    }
  }

  let externalRootCount = 0;
  let contentNodeCount = 0;
  for (const u of units) {
    if (u.root.isExternal) externalRootCount += 1;
    contentNodeCount += countContent(u.root);
  }

  return {
    units,
    stats: { cutUnitCount: units.length, externalRootCount, contentNodeCount },
  };
}

/**
 * 纯 posix 目录名(无 node 依赖,保持 core 纯函数)。
 * `a/b.json` → `a`;`b.json` → `.`;`a/` → `a`。
 */
function posixDirname(p: string): string {
  const i = p.lastIndexOf('/');
  return i <= 0 ? '.' : p.slice(0, i);
}

/** 纯 posix join + 归一(去 `.`/空段、折叠重复分隔符、回退 `..`),不依赖 node:path。 */
function posixJoin(baseDir: string, uri: string): string {
  const out: string[] = [];
  for (const seg of `${baseDir}/${uri}`.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') out.pop();
    else out.push(seg);
  }
  return out.join('/');
}

/**
 * 最深叶子单元(leafMode)收集器 —— 用户决策「最高 LOD 直接显示」的选择单元。
 *
 * 设计(2026-08-19 用户确认,偏离本模块头注释的「禁止摘叶」约束):
 * - **选择单元 = 最深 content 叶子**(hasContent 且无 hasContent 后代),每个叶子
 *   作为一个独立 Route Tile。Route Tileset 不保留 LOD 层级。
 * - **为何能摘叶**:叶子无更深层可下钻,Cesium 对叶子 tile 无论 SSE 是否满足都会渲染
 *   (见 Cesium3DTilesetBaseTraversal 的 stoppedRefining 分支),故航带内最高清晰度
 *   模型在任意相机高度均可见——ge 只决定是否细化,不决定可见性。位置正确性由累计
 *   世界变换保证(叶子世界 = 全部祖先 transform 累计,与子树模式一致)。
 * - **偏离约束的影响**:叶子间的 HLOD/refine 父子关系不保留(用户明确选择);
 *   合成根仍无 content;leaf 的 content 即其自身 b3dm,每叶一个独立文件,无重复 URI。
 * - **contentFileRel**:叶子 content 相对 dataset 根的完整路径,供 Resource Resolver
 *   生成稳定 URL,并作为该叶子在服务端的唯一标识(叶子的 `root.uri` 是其所处文件,
 *   同一文件的多个叶子会撞 id,不能用)。
 */
export function buildDeepestLeafUnits(root: TileNode): CutUnit[] {
  function hasContentDescendant(n: TileNode): boolean {
    return n.children.some((c) => c.hasContent || hasContentDescendant(c));
  }
  function collect(n: TileNode, acc: TileNode[]): void {
    if (n.hasContent && !hasContentDescendant(n)) {
      acc.push(n);
      return;
    }
    for (const c of n.children) collect(c, acc);
  }
  const leaves: TileNode[] = [];
  collect(root, leaves);

  const worldOf = resolveTree(root);
  return leaves.map((leaf) => ({
    root: leaf,
    worldTransform: worldOf.get(leaf)!,
    footprint: resolveFootprint(leaf.boundingVolume, worldOf.get(leaf)!),
    estimatedBytes: 0,
    contentFileRel:
      leaf.contentUri !== undefined
        ? posixJoin(posixDirname(leaf.uri), leaf.contentUri)
        : leaf.uri,
  }));
}
