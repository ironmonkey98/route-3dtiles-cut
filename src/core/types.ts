/**
 * 3D Tiles 核心类型定义。
 *
 * 约定:
 * - 矩阵 `Mat4` 为 **列主序 4×4** 仿射变换,与 3D Tiles 规范 `transform`
 *   数组(16 个数)及 Cesium `Matrix4` 完全一致。
 * - Bounding Volume 用判别联合表示,region 用十进制度、box/sphere 用 ECEF 米。
 */

/** 列主序 4×4 仿射矩阵,16 个数,transform[3] 恒为 0,transform[15] 恒为 1。 */
export type Mat4 = [
  number, number, number, number,
  number, number, number, number,
  number, number, number, number,
  number, number, number, number,
];

/** WGS84 经纬度/高程(ECEF 米之外的地理表达)。 */
export interface LonLat {
  lon: number;
  lat: number;
}

/** 3D Tiles boundingVolume 的三种形式(判别联合)。 */
export type BoundingVolume =
  | {
      /** region: 经度, 纬度, 均为弧度;[west, south, east, north, minHeight, maxHeight] */
      type: 'region';
      region: [number, number, number, number, number, number];
    }
  | {
      /** box: [centerX, centerY, centerZ, halfAxis0X, halfAxis0Y, halfAxis0Z, halfAxis1X, halfAxis1Y, halfAxis1Z, halfAxis2X, halfAxis2Y, halfAxis2Z] */
      type: 'box';
      box: [
        number, number, number,
        number, number, number,
        number, number, number,
        number, number, number,
      ];
    }
  | {
      /** sphere: [centerX, centerY, centerZ, radius] */
      type: 'sphere';
      sphere: [number, number, number, number];
    };

/** 解析后的 3D Tiles 节点(保留生成 tileset 所需的全部字段)。 */
export interface TileNode {
  /** 在所属 tileset 中的相对 URI 路径,如 "BlockAB/tileset.json"。 */
  uri: string;
  transform: Mat4 | null;
  boundingVolume: BoundingVolume;
  geometricError: number;
  refine: 'ADD' | 'REPLACE';
  /** 该节点是否有 content(b3dm/glTF 模型);叶子与中间节点都可能带 content。 */
  hasContent: boolean;
  /** content 的原始 uri(相对本 tileset),用于 Resource Resolver。 */
  contentUri?: string;
  /** 子节点。external tileset 的引用体现在父节点的 child.uri 指向另一 tileset.json。 */
  children: TileNode[];
  /** 是否 external tileset 引用(该节点的 uri 指向一个 tileset.json)。 */
  isExternal: boolean;
}

/** 一个 Cut Unit:可独立引用的完整子树。 */
export interface CutUnit {
  /** 子树根节点(其 transform 为局部,未累计)。 */
  root: TileNode;
  /** 该 Cut Unit Root 相对数据集全局坐标系的累计变换。 */
  worldTransform: Mat4;
  /** 世界坐标下的保守 2D 范围(供空间索引与相交),WGS84 经纬度(十进制度)。 */
  footprint: {
    minLon: number;
    minLat: number;
    maxLon: number;
    maxLat: number;
  };
  /** 估算的 content 字节数(用于 reductionRatio)。 */
  estimatedBytes: number;
  /**
   * 最深叶子单元(leafMode)专属:该叶子 content(b3dm)相对 dataset 根的完整路径
   * (= dirname(root.uri) + root.contentUri,叶子内联定义在其所属 tileset 文件内)。
   * 供 Resource Resolver 生成稳定 URL,并在服务端作为该叶子的唯一标识。
   * 普通(子树)Cut Unit 无此字段。
   */
  contentFileRel?: string;
}

/** 航线点: [lon, lat, alt]。 */
export type RoutePoint = [number, number, number];

/** route 裁切服务的请求。 */
export interface RouteCutRequest {
  datasetId: string;
  route: RoutePoint[];
  bufferMeters: number;
  /** 实际筛选半径 = bufferMeters * safetyMargin,默认 1.3。 */
  safetyMargin?: number;
}

/** route 裁切服务的响应。 */
export interface RouteCutResponse {
  routeTilesetId: string;
  tilesetUrl: string;
  cutUnitCount: number;
  selectedCutUnitIds: string[];
  estimatedSelectedBytes: number;
  estimatedTotalBytes: number;
  reductionRatio: number;
}
