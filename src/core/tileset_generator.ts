/**
 * tileset_generator —— 把选中的 Cut Unit 生成为 Route Tileset(Tileset of Tilesets)。
 *
 * 输出结构(文档第 7 节 / CLAUDE.md 核心架构):
 * - **Synthetic Root**:纯组织节点,**不含**覆盖整区的大范围 content(避免父级 root
 *   content 仍加载整个区域低精度模型);boundingVolume 为全部命中单元世界范围的
 *   保守 region 并集;geometricError 取命中单元最大值(防 Cesium 过早裁掉);
 *   refine REPLACE。根自身不设 transform:子节点 transform 已把数据集全局变换
 *   全部摊平进自身,region BV 即绝对 WGS84,不依赖任何局部帧(见下)。
 * - **子节点(external 引用)**:`content.uri = contentBaseUrl + '/' + 单元所在文件相对路径`,
 *   指向**原 tileset 文件**(不重写 b3dm,资源只保留一份)。
 *   transform = `W_content × T_local⁻¹`,其中
 *     W_content —— 单元内容相对数据集全局的世界变换(含被引用文件根自身变换);
 *     T_local   —— 被引用 external 文件根节点的局部 transform。
 *   于是 Cesium 的内容世界 = 路由根(I) × childTransform × T_local = W_content,与原树一致,
 *   不重复施加 transform(文档「Transform 累计」约束,禁止凭经验)。
 * - **子节点 BV 统一用保守 region**(世界 footprint + 世界高程范围),对 box/sphere/
 *   region 三种源 BV 一致安全,规避「复制局部 BV 在引用帧旋转 → 漏选」风险。
 *
 * 本模块只做纯函数组装(入 units,出可序列化对象),不读文件、不写文件。
 */

import { multiply, invertAffine, identity } from './transform_resolver';
import { resolveWorldHeightRange } from './bounding_volume_resolver';
import type { CutUnit, Mat4 } from './types';

const DEG2RAD = Math.PI / 180;

export interface RouteTilesetOptions {
  /** 单元资源对外可访问的基础 URL,如 `/3dtiles/wuyuan/content`。 */
  contentBaseUrl: string;
  /** 原数据集 `asset` 对象原样沿用(保留 gltfUpAxis 等;缺省给 1.0)。 */
  asset?: Record<string, unknown>;
  /**
   * 合成根的 geometricError(可选)。
   * Synthetic Root 替代的是**原数据集根**,故取原数据集根的 geometricError:
   * 必须**大于**任一命中单元的 geometricError,否则 Cesium 在远处判定根 SSE 已
   * 满足误差(根又无 content)就不再下探到单元层 → 什么都不显示。
   * 缺省取命中单元最大值(此时建议同时把 camera 拉近到单元层)。 */
  rootGeometricError?: number;
  /**
   * 最深叶子扁平模式(用户决策「最高 LOD 直接显示」)。
   * 每个单元是一个 content 叶子,content 即其 b3dm(contentFileRel),无子帧变换,
   * 子节点 transform = 单元累计世界变换;ge 保持叶子真实值(叶子无更深层可下钻,
   * Cesium 对其无条件渲染,故 ge 不再决定可见距离)。
   * 注意:此模式下合成根须给足够大的 rootGeometricError(如原数据集根 ge),
   * 否则根 SSE 过早满足而停止下探,叶子不加载。 */
  leafMode?: boolean;
}

/** buildRouteTileset 的结果:可序列化的 route tileset + 合成根 region 包围盒。 */
export interface RouteTilesetResult {
  tileset: Record<string, unknown>;
  bounds: {
    west: number;
    south: number;
    east: number;
    north: number;
    minHeight: number;
    maxHeight: number;
  };
}

/** 空数组的合成根最小 region 兜底(避免无穷)。实际生成时由单元并集覆盖。 */
const EMPTY_REGION = {
  west: Infinity,
  south: Infinity,
  east: -Infinity,
  north: -Infinity,
  minHeight: Infinity,
  maxHeight: -Infinity,
};

/** 经纬度包围盒并集(十进制度,容忍 Infinity)。 */
function trackRegion(
  acc: typeof EMPTY_REGION,
  fp: CutUnit['footprint'],
  [minH, maxH]: [number, number],
): void {
  if (fp.minLon < acc.west) acc.west = fp.minLon;
  if (fp.minLat < acc.south) acc.south = fp.minLat;
  if (fp.maxLon > acc.east) acc.east = fp.maxLon;
  if (fp.maxLat > acc.north) acc.north = fp.maxLat;
  if (minH < acc.minHeight) acc.minHeight = minH;
  if (maxH > acc.maxHeight) acc.maxHeight = maxH;
}

/**
 * 解析一个 Cut Unit 应引用的 external 文件,及其内容世界变换 / 被引用根局部变换。
 *
 * - 根为 external 引用节点(d1,footprint 未超尺度而保留引用层):
 *   引用的文件是 `root.contentUri`(.json),被引用文件根是 `root.children[0]`。
 *   内容世界 W_content = 引用节点世界 W × T_local。
 * - 根为普通含内容节点(d2,倾斜摄影块根):
 *   它所在的 tileset 文件即 `root.uri`(本 .json 文件),根自身 transform 即 T_local。
 *   内容世界 W_content = 单元世界变换(已含 T_local)。
 *
 * 两种情形统一满足:`W_content = routeRoot(I) × childTransform × T_local`,
 * 即 `childTransform = W_content × T_local⁻¹`。
 *
 * leafMode(最深叶子)是第三种:叶子 content 即其自身 b3dm,无子帧变换,
 * T_local = I,childTransform = W_content(累计世界变换),fileRel = contentFileRel。
 */
function resolveExternal(u: CutUnit, leafMode: boolean): { contentWorld: Mat4; tLocal: Mat4; fileRel: string } {
  if (leafMode) {
    return {
      contentWorld: u.worldTransform,
      tLocal: identity(),
      fileRel: u.contentFileRel ?? u.root.uri,
    };
  }
  if (u.root.isExternal) {
    const child = u.root.children[0];
    const tLocal = child?.transform ?? identity();
    const contentWorld = multiply(u.worldTransform, tLocal);
    // 被引用 external 文件相对数据集根的完整路径 = child.uri(parser 已归一化)。
    // 不能用 root.contentUri——它是相对引用节点所在文件目录的(如 `BlockYABX_L17_3.json`
    // 相对 `BlockYABX/tileset.json`),直接拼接会丢失目录前缀 → 404。
    const fileRel = child?.uri ?? u.root.contentUri ?? u.root.uri;
    return { contentWorld, tLocal, fileRel };
  }
  const tLocal = u.root.transform ?? identity();
  return { contentWorld: u.worldTransform, tLocal, fileRel: u.root.uri };
}

/**
 * 由选中的 Cut Unit 生成 Route Tileset(JSON 可序列化)。
 * @param units 本次任务命中的 Cut Unit(已按走廊筛选,顺序无关)
 * @param opts contentBaseUrl 等生成参数
 */
export function buildRouteTileset(units: CutUnit[], opts: RouteTilesetOptions): RouteTilesetResult {
  const children: Record<string, unknown>[] = [];
  const region = { ...EMPTY_REGION };
  // 合成根 geometricError:优先取原数据集根(保证下探),至少不低于命中单元最大值。
  let rootError = opts.rootGeometricError ?? 0;

  for (const u of units) {
    const { contentWorld, tLocal, fileRel } = resolveExternal(u, opts.leafMode === true);
    const childTransform = multiply(contentWorld, invertAffine(tLocal));

    const [minH, maxH] = resolveWorldHeightRange(u.root.boundingVolume, u.worldTransform);
    trackRegion(region, u.footprint, [minH, maxH]);
    if (u.root.geometricError > rootError) rootError = u.root.geometricError;

    children.push({
      refine: u.root.refine === 'ADD' ? 'ADD' : 'REPLACE',
      geometricError: u.root.geometricError,
      boundingVolume: {
        type: 'region',
        region: [
          u.footprint.minLon * DEG2RAD,
          u.footprint.minLat * DEG2RAD,
          u.footprint.maxLon * DEG2RAD,
          u.footprint.maxLat * DEG2RAD,
          minH,
          maxH,
        ],
      },
      transform: childTransform,
      content: { uri: `${opts.contentBaseUrl}/${fileRel}` },
    });
  }

  // 全部命中单元 geometricError 可能均为 0(源数据缺省):此时合成根同样为 0,
  // Cesium 会立即下探到子层,行为仍是「选中即加载」,无需兜底。
  // 空选(units=[])时 region 仍是 ±Infinity,序列化非法:钳到退化 region(零面积,不影响行为)。
  const fin = (v: number): number => (Number.isFinite(v) ? v : 0);
  const tileset: Record<string, unknown> = {
    asset: opts.asset && Object.keys(opts.asset).length > 0 ? opts.asset : { version: '1.0' },
    geometricError: rootError,
    root: {
      refine: 'REPLACE',
      geometricError: rootError,
      boundingVolume: {
        type: 'region',
        region: [
          fin(region.west) * DEG2RAD,
          fin(region.south) * DEG2RAD,
          fin(region.east) * DEG2RAD,
          fin(region.north) * DEG2RAD,
          fin(region.minHeight),
          fin(region.maxHeight),
        ],
      },
      children,
    },
  };

  return { tileset, bounds: region };
}
