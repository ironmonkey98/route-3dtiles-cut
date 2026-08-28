/**
 * tile_selector —— 由航线走廊选出命中的 Cut Unit(两阶段:粗筛 + 精筛)。
 *
 * 职责(文档第 5 / 6 节):
 * - **粗筛**:用走廊整体包围盒 `corridorBBox(corridor)` 查空间索引(R-Tree),
 *   把"全量 Cut Unit"快速缩到"候选集"(bbox 相交)。此步保守,可能多选。
 * - **精筛**:对候选逐个用 `corridorIntersectsFootprint` 做精确最近距离判定
 *   (折线到 footprint 矩形距离 ≤ effectiveBufferMeters),去掉被 bbox 粗筛误纳的。
 * - **保守原则**:"允许多选、禁止漏选"。粗筛与精筛都只做 2D,不做 3D 布尔相交。
 *   高度**不作为删除条件**(避免建筑立面 / 桥梁 / 高架被误删)。
 *
 * 估算:
 * - reductionRatio = 1 − 选中字节 / 总字节(裁掉的数据占比;0=未裁,1=全裁)。
 * - 字节数取自 Cut Unit 的 estimatedBytes(cut_unit_builder 估算)。
 */

import { SpatialIndex } from './spatial_index';
import { corridorBBox, corridorIntersectsFootprint } from './route_corridor';
import type { RouteCorridor } from './route_corridor';
import type { CutUnit } from './types';

/** 一次裁切的选择结果(供 tileset_generator 组织 Route Tileset + 前端展示)。 */
export interface CutSelection {
  /** 被选中的 Cut Unit(已按精筛确认,宁多勿漏)。 */
  selected: CutUnit[];
  /** 该选择对应的走廊(前端绘制航线 + buffer)。 */
  corridor: RouteCorridor;
  /** 统计(字节 / 单元数 / 减少比例)。 */
  stats: {
    /** 数据集内 Cut Unit 总数。 */
    totalCount: number;
    /** 命中走廊的 Cut Unit 数。 */
    selectedCount: number;
    /** 数据集估算总字节。 */
    estimatedTotalBytes: number;
    /** 选中 Cut Unit 估算字节。 */
    estimatedSelectedBytes: number;
    /** 裁掉的数据占比 = 1 − 选中/总(0=未裁,1=全裁;总字节为 0 时取 0)。 */
    reductionRatio: number;
  };
}

function sumBytes(units: CutUnit[]): number {
  let s = 0;
  for (const u of units) s += u.estimatedBytes;
  return s;
}

/**
 * 选出命中走廊的 Cut Unit。
 * @param corridor 已由 buildCorridor 构造的走廊。
 * @param units 数据集的全部 Cut Unit(粗筛索引 + 总字节统计来源)。
 */
export function selectCutUnits(corridor: RouteCorridor, units: CutUnit[]): CutSelection {
  const index = new SpatialIndex<CutUnit>((u) => u.footprint);
  index.build(units);

  // 粗筛:走廊整体 bbox 相交的候选(保守,可能多选)。
  const candidates = index.query(corridorBBox(corridor));
  // 精筛:精确最近距离判定,去掉 bbox 误纳者。
  const selected = candidates.filter((u) => corridorIntersectsFootprint(corridor, u.footprint));

  const estimatedTotalBytes = sumBytes(units);
  const estimatedSelectedBytes = sumBytes(selected);

  return {
    selected,
    corridor,
    stats: {
      totalCount: units.length,
      selectedCount: selected.length,
      estimatedTotalBytes,
      estimatedSelectedBytes,
      reductionRatio: estimatedTotalBytes > 0 ? 1 - estimatedSelectedBytes / estimatedTotalBytes : 0,
    },
  };
}
