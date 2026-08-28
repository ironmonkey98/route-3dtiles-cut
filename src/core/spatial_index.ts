/**
 * spatial_index —— 内存 R-Tree(STR 批量装载),按 bbox 空间索引 Cut Unit footprint。
 *
 * 职责(文档第 5 节 / 阶段 1 一次性预处理):
 * - 任务快速裁切阶段**不扫描模型文件**,主要靠空间索引把"全量 Cut Unit"快速缩到"候选集"。
 * - 粗筛:用走廊的经纬度包围盒(corridorBBox)查 R-Tree,取所有 bbox 相交的 Cut Unit 为候选。
 * - 精筛在 tile_selector 用 corridorIntersectsFootprint 做(此处只管几何包围盒相交,保守)。
 *
 * 实现说明:
 * - **STR(Sort-Tile-Recursive)批量装载**:索引一次建好、只读查询,契合两阶段设计
 *   (阶段 1 建索引、阶段 2 查询),因此只做批量装载,不做增量插入/分裂(YAGNI)。
 * - 每节点 ≤ capacity 个子项;按 lon 中心排序 → 切 slab → slab 内按 lat 中心排序 → 连续 capacity 个成节点,
 *   自底向上逐层打包,得到一棵平衡、空间局部性好的 R-Tree。
 * - 相交判定为轴对齐经纬度 bbox 相交(数据在厦门 ~118°E,不涉及 ±180° 跨日经线,故不做环绕处理)。
 */

import type { LonLatBox } from './bounding_volume_resolver';

/** R-Tree 内部节点(叶子存 items,内部节点存 children,二者其一非空)。 */
interface RTreeNode<T> {
  bbox: LonLatBox;
  isLeaf: boolean;
  items: T[];
  children: RTreeNode<T>[];
}

/** 待打包单元:叶子层带 item,内部层带 child。 */
interface Unit<T> {
  bbox: LonLatBox;
  item?: T;
  child?: RTreeNode<T>;
}

function centerLon(b: LonLatBox): number {
  return (b.minLon + b.maxLon) / 2;
}

function centerLat(b: LonLatBox): number {
  return (b.minLat + b.maxLat) / 2;
}

/** 轴对齐 bbox 相交(含边接触,保守)。 */
function intersects(a: LonLatBox, b: LonLatBox): boolean {
  return (
    a.maxLon >= b.minLon && a.minLon <= b.maxLon &&
    a.maxLat >= b.minLat && a.minLat <= b.maxLat
  );
}

/** 合并一组 bbox 为一个包围盒。 */
function union(bxs: LonLatBox[]): LonLatBox {
  let minLon = Infinity;
  let minLat = Infinity;
  let maxLon = -Infinity;
  let maxLat = -Infinity;
  for (const b of bxs) {
    if (b.minLon < minLon) minLon = b.minLon;
    if (b.maxLon > maxLon) maxLon = b.maxLon;
    if (b.minLat < minLat) minLat = b.minLat;
    if (b.maxLat > maxLat) maxLat = b.maxLat;
  }
  return { minLon, minLat, maxLon, maxLat };
}

/** 由一组单元生成一个节点(带 item → 叶子;带 child → 内部)。单元数 ≤ capacity。 */
function makeNodeFromUnits<T>(units: Unit<T>[]): RTreeNode<T> {
  const bbox = union(units.map((u) => u.bbox));
  if (units[0]!.item !== undefined) {
    return { bbox, isLeaf: true, items: units.map((u) => u.item!), children: [] };
  }
  return { bbox, isLeaf: false, items: [], children: units.map((u) => u.child!) };
}

/**
 * STR 单层打包:把 units(≤ 任意数量)打成 capacity 个一组的多节点,返回上一级节点数组。
 * units.length ≤ capacity 时返回单节点(顶层即根)。
 */
function strPackLevel<T>(units: Unit<T>[], capacity: number): RTreeNode<T>[] {
  if (units.length <= capacity) {
    return [makeNodeFromUnits(units)];
  }
  // slab 数取 sqrt 量级,使每个 slab 的项数近似方形 → 良好空间局部性。
  const slabCount = Math.max(1, Math.ceil(Math.sqrt(units.length / capacity)));
  const slabSize = Math.ceil(units.length / slabCount);
  const byLon = [...units].sort((a, b) => centerLon(a.bbox) - centerLon(b.bbox));
  const out: RTreeNode<T>[] = [];
  for (let i = 0; i < byLon.length; i += slabSize) {
    const slab = byLon.slice(i, i + slabSize).sort((a, b) => centerLat(a.bbox) - centerLat(b.bbox));
    for (let j = 0; j < slab.length; j += capacity) {
      out.push(makeNodeFromUnits(slab.slice(j, j + capacity)));
    }
  }
  return out;
}

/**
 * 内存 R-Tree。泛型:索引任意带 bbox 的对象(本仓库用于 Cut Unit)。
 * 用法:new SpatialIndex(cu => cu.footprint).build(units),再用 index.query(window) 取候选。
 */
export class SpatialIndex<T> {
  private root: RTreeNode<T> | null = null;
  private count = 0;

  constructor(
    private readonly bboxOf: (item: T) => LonLatBox,
    private readonly capacity: number = 16,
  ) {
    if (capacity < 1) throw new Error('SpatialIndex: capacity 必须 ≥ 1');
  }

  /** 批量装载(会清空旧数据)。 */
  build(items: T[]): void {
    this.count = items.length;
    if (items.length === 0) {
      this.root = null;
      return;
    }
    const leafUnits: Unit<T>[] = items.map((it) => ({ bbox: this.bboxOf(it), item: it }));
    let level = strPackLevel(leafUnits, this.capacity);
    while (level.length > 1) {
      level = strPackLevel(level.map((node) => ({ bbox: node.bbox, child: node })), this.capacity);
    }
    this.root = level[0]!;
  }

  /** 查询所有 bbox 与 window 相交的项(保守粗筛)。 */
  query(window: LonLatBox): T[] {
    const out: T[] = [];
    const stack: RTreeNode<T>[] = this.root ? [this.root] : [];
    while (stack.length) {
      const node = stack.pop()!;
      if (!intersects(node.bbox, window)) continue;
      if (node.isLeaf) {
        for (const it of node.items) {
          if (intersects(this.bboxOf(it), window)) out.push(it);
        }
      } else {
        for (const ch of node.children) stack.push(ch);
      }
    }
    return out;
  }

  /** 已装载项数。 */
  get size(): number {
    return this.count;
  }
}
