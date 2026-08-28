/**
 * serve —— 本仓库独立演示页的后端(纯 Node http,无第三方 web 框架)。
 *
 * 职责:
 * - 暴露文档第 13 节 API:`POST /api/3dtiles/route-cut`,请求
 *   `{ datasetId, route:[lon,lat,alt][], bufferMeters, safetyMargin? }`。
 *   处理器**直接跑真实 core 流水线**(parseDataset → buildDeepestLeafUnits →
 *   buildCorridor → selectCutUnits → buildRouteTileset),不造假数据:
 *     数据集全部 Cut Unit 的 footprint(带 selected 标记)+ 走廊(航线+外轮廓)
 *     + 统计(单元数/字节/裁减比)+ **生成的 Route Tileset**(tilesetUrl)。
 * - 数据资源托管(Resource Resolver 稳定 URL):`/3dtiles/{datasetId}/content/*`
 *   → 数据集根目录原样映射(b3dm / glb / 纹理 / external tileset 不重写,只此一份)。
 * - Route Tileset 托管:`/route-tilesets/{id}/tileset.json`(进程内存注册表)。
 * - 静态托管:演示页 `demo/public/*`,Cesium 构建 `node_modules/cesium/Build/Cesium/*`。
 *
 * 演示定位:展示「航线 → 走廊 → 命中 Cut Unit → 生成 Route Tileset」全链路,
 * 前端用 Cesium 加载**真实 b3dm 三维模型**(仅命中单元),2D 航线/走廊/命中框作为
 * 可切换叠加层。
 *
 * 运行:npm run demo(= tsx src/demo/serve.ts),默认端口 5173,
 *   可用 PORT 环境变量覆盖。
 */

import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { existsSync, statSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, URL } from 'node:url';

import { parseDataset } from '../core/tileset_parser';
import { buildDeepestLeafUnits } from '../core/cut_unit_builder';
import { buildCorridor } from '../core/route_corridor';
import { selectCutUnits } from '../core/tile_selector';
import { buildRouteTileset } from '../core/tileset_generator';
import { buildPreloadManifest } from '../tiles-cache/manifest';
import type { RoutePoint } from '../core/types';

// ---- 静态资源缓存 ----
// b3dm/glb/纹理/外部 tileset json 均不变(数据只此一份),可长缓存:
// 浏览器缓存后,route-cut 重建 tileset 时 b3dm 走缓存,不再反复下载/闪烁。
const LONG_CACHE = 'public, max-age=31536000, immutable';
// 演示页 html 需即时生效,不缓存。
const NO_CACHE = 'no-cache';

// ---- 路径基准 ----
const HERE = path.dirname(fileURLToPath(import.meta.url)); // src/demo
const PUBLIC_DIR = path.resolve(HERE, '../../demo/public');
const CESIUM_DIR = path.resolve(HERE, '../../node_modules/cesium/Build/Cesium');
const PORT = Number(process.env.PORT ?? 5173);
// 默认仅允许本机浏览器访问,避免演示服务暴露真实数据资源。
const HOST = process.env.HOST ?? '127.0.0.1';

// ---- 本地数据集注册(演示用,均为片状数据)----
// 警航模型0327 文件夹:18 个独立三维数据集,供"一次性全部加载"(复合 tileset)。
//   model 系列内容根在 {dir}/download/terra_b3dms;terra 系列根目录即内容(无 /download/)。
//   已排除 3 个完全重复(model 6 = model 5、model 12 = model 11、terra_b3dms 5 = terra_b3dms 4)。
const JH = '/Users/yehong/警航模型0327/警航3D模型';
const DATASETS: Record<string, string> = {
  wuyuan: '/Users/yehong/Downloads/terra_b3dms',
  huli: '/Users/yehong/Downloads/湖里分局/download/terra_b3dms',
  // 方案A 测试数据集(原生金字塔 vs leafMode 走廊裁切对比):均为多级别 HLOD 金字塔。
  model4: '/Users/yehong/Downloads/model 4/download/terra_b3dms',
  model5: '/Users/yehong/Downloads/model 5/download/terra_b3dms',
  model6: '/Users/yehong/Downloads/model 6/download/terra_b3dms',
  // —— 警航模型0327(jh_ 前缀,复合"全部"加载源)——
  jh_model: JH + '/model/download/terra_b3dms',
  jh_model2: JH + '/model 2/download/terra_b3dms',
  jh_model3: JH + '/model 3/download/terra_b3dms',
  jh_model4: JH + '/model 4/download/terra_b3dms',
  jh_model5: JH + '/model 5/download/terra_b3dms',
  jh_model7: JH + '/model 7/download/terra_b3dms',
  jh_model8: JH + '/model 8/download/terra_b3dms',
  jh_model9: JH + '/model 9/download/terra_b3dms',
  jh_model10: JH + '/model 10/download/terra_b3dms',
  jh_model11: JH + '/model 11/download/terra_b3dms',
  jh_model13: JH + '/model 13/download/terra_b3dms',
  jh_terra: JH + '/terra_b3dms',
  jh_terra2: JH + '/terra_b3dms 2',
  jh_terra3: JH + '/terra_b3dms 3',
  jh_terra4: JH + '/terra_b3dms 4',
  jh_terra6: JH + '/terra_b3dms 6',
  jh_terra7: JH + '/terra_b3dms 7',
  jh_terra8: JH + '/terra_b3dms 8',
};
const DEFAULT_DATASET = 'wuyuan';
/**
 * 选择单元 = **最深 content 叶子**(用户决策「最高 LOD 直接显示」):Route Tileset
 * 不保留 LOD 层级,每个最深叶子一个独立 Route Tile。Cesium 对叶子无条件渲染,
 * 航带内最高清晰度模型在任意相机高度可见(见 cut_unit_builder.buildDeepestLeafUnits)。
 */

/** 解析并建 Cut Unit 的结果缓存:route/buffer 变化时不必重读文件(裁切很快,但解析较重)。 */
interface Prepared {
  datasetId: string;
  totalUnits: number;
  /** 全部 Cut Unit 的 footprint(前端画"淡显"全集)。 */
  footprints: { id: string; minLon: number; minLat: number; maxLon: number; maxLat: number }[];
  bbox: { minLon: number; minLat: number; maxLon: number; maxLat: number };
  estimatedTotalBytes: number;
  /** 原数据集 asset 对象(route tileset 需沿用,保留 gltfUpAxis 等)。 */
  asset: Record<string, unknown>;
  /** 原数据集根的 geometricError(route tileset 合成根用,保证下探到命中单元)。 */
  datasetGeometricError: number;
  /** 原始 units,selectCutUnits 用。 */
  raw: ReturnType<typeof buildDeepestLeafUnits>;
}

const preparedCache = new Map<string, Prepared>();
const preloadManifestCache = new Map<string, ReturnType<typeof buildPreloadManifest>>();

/** 已生成的 Route Tileset 注册表:route-cut 返回 tilesetUrl,前端按 id 拉取。 */
interface RouteTilesetRecord {
  id: string;
  datasetId: string;
  selectedUnitCount: number;
  tileset: Record<string, unknown>;
}
const routeTilesets = new Map<string, RouteTilesetRecord>();

// ---- 复合 Tileset of Tilesets:"一次性全部加载" ----
// 合成 REPLACE 根,children 为 18 个 external tileset 引用(uri → 各数据集
// tileset.json)。每次 child 仍是完整 HLOD 子树(保留 LOD,不摘叶),单条
// fromUrl 走一次遍历 + 一个共享 §5.3 内存预算。前提(已核实):18 个 root
// 均无 transform(ECEF 全局系)、box BV、refine REPLACE → 无需累计变换。

/** "全部"数据集 id:复合 tileset 的子集,与 DATASETS 的 18 个 jh_ 条目一一对应。 */
const ALL_DATASETS = [
  'jh_model', 'jh_model2', 'jh_model3', 'jh_model4', 'jh_model5',
  'jh_model7', 'jh_model8', 'jh_model9', 'jh_model10', 'jh_model11', 'jh_model13',
  'jh_terra', 'jh_terra2', 'jh_terra3', 'jh_terra4', 'jh_terra6', 'jh_terra7', 'jh_terra8',
];

type Box12 = readonly [
  number, number, number,
  number, number, number,
  number, number, number,
  number, number, number,
];
type EcefSphere = readonly [number, number, number, number];

/** 将外部 JSON 数组校验为 12 数 box,避免复合根把非法 BV 传播给 Cesium。 */
function asBox12(box: readonly number[]): Box12 {
  if (box.length !== 12 || box.some((v) => !Number.isFinite(v))) {
    throw new Error('root boundingVolume.box 必须包含 12 个有限数值');
  }
  return box as Box12;
}

/** 无 transform 的 3D Tiles box 数组(12 数)→ ECEF 包围球 [cx,cy,cz,r]。
 *  本数据实际布局为 **center-first**:`[center(3), x轴(3), y轴(3), z轴(3)]`
 *  (已核实 18 个 root 一致,非 3D Tiles 标准的 center-last)。轴对齐(对角元为 0),
 *  中心 = b0,b1,b2,半径 = 三半轴向量模长之和(保守,含 box 尺寸)。 */
function boxToEcefSphere(box: readonly number[]): EcefSphere {
  const [cx, cy, cz, ax0, ax1, ax2, ay0, ay1, ay2, az0, az1, az2] = asBox12(box);
  const len = (x: number, y: number, z: number) => Math.hypot(x, y, z);
  const ax = len(ax0, ax1, ax2);
  const ay = len(ay0, ay1, ay2);
  const az = len(az0, az1, az2);
  return [cx, cy, cz, ax + ay + az];
}

/** 读某数据集 root tileset.json 的 box/geometricError(缺失时给保守兜底)。 */
function readRootMeta(datasetId: string): { box: number[] | null; geometricError: number } {
  const rootPath = DATASETS[datasetId];
  if (!rootPath) return { box: null, geometricError: 4096 };
  try {
    const ts = JSON.parse(readFileSync(path.join(rootPath, 'tileset.json'), 'utf8'));
    const rawBox = ts?.root?.boundingVolume?.box;
    const box = Array.isArray(rawBox)
      && rawBox.length === 12
      && rawBox.every((v): v is number => typeof v === 'number' && Number.isFinite(v))
      ? rawBox
      : null;
    const ge = typeof ts?.root?.geometricError === 'number' ? ts.root.geometricError : 4096;
    return { box, geometricError: ge };
  } catch {
    return { box: null, geometricError: 4096 };
  }
}

/** 构造复合根:18 个 external child + 全局包围球 + 取最大 geometricError。 */
function buildCompositeTileset(): Record<string, unknown> {
  const spheres: EcefSphere[] = [];
  let maxGe = 0;
  const children = ALL_DATASETS.map((id) => {
    const { box, geometricError } = readRootMeta(id);
    if (geometricError > maxGe) maxGe = geometricError;
    const sphere: EcefSphere = box
      ? boxToEcefSphere(box)
      : [-2737526, 5122506, 2626782, 30000];
    spheres.push(sphere);
    return {
      boundingVolume: { sphere },
      geometricError,
      refine: 'REPLACE',
      // external tileset 引用:Tile 节点无顶层 uri 字段,须用 content.uri(对象形式)
      // 指向 tileset.json(Cesium 据此加载为 external tileset)。稳定 URL(CLAUDE.md Resource Resolver)。
      // 注意:content 必须是对象而非数组——数组放在 content(单数)下会让 Cesium 读到
      // contentHeader.uri === undefined,内容资源回落为复合文件自身,导致无限递归加载。
      content: { uri: `/3dtiles/${id}/content/tileset.json` },
    };
  });

  // 全局包围球 = 各 child 球心 + 半径 的并(球心均值 + 到最远球心距离 + 该球半径)。
  const n = spheres.length;
  const c: [number, number, number] = [0, 0, 0];
  for (const [x, y, z] of spheres) { c[0] += x; c[1] += y; c[2] += z; }
  c[0] /= n; c[1] /= n; c[2] /= n;
  let maxDist = 0;
  for (const [x, y, z] of spheres) {
    const d = Math.hypot(x - c[0], y - c[1], z - c[2]);
    if (d > maxDist) maxDist = d;
  }
  let maxChildR = 0;
  for (const [, , , radius] of spheres) if (radius > maxChildR) maxChildR = radius;
  const rootSphere: EcefSphere = [c[0], c[1], c[2], maxDist + maxChildR];

  return {
    // 源数据的 glTF 均为 Z-up。复合入口也必须声明同一轴向；否则 Cesium
    // 会按默认 Y-up 解释外部 tileset 中的模型，导致全部模型相对地面竖直。
    asset: {
      version: '1.1',
      gltfUpAxis: 'Z',
      extras: { semanticType: 'composite-route-cut' },
    },
    geometricError: maxGe,
    root: {
      boundingVolume: { sphere: rootSphere },
      geometricError: maxGe,
      refine: 'REPLACE',
      children,
    },
  };
}

function prepare(datasetId: string): Prepared {
  const cached = preparedCache.get(datasetId);
  if (cached) return cached;

  const rootPath = DATASETS[datasetId];
  if (!rootPath || !existsSync(rootPath)) {
    throw new Error(`未知或不可访问的数据集:${datasetId}(可用:Object.keys 见 /api/datasets)`);
  }
  const { root, meta } = parseDataset(rootPath);
  const units = buildDeepestLeafUnits(root);

  const footprints = units.map((u) => ({
    // 唯一标识 = 叶子 content 相对 dataset 根的完整路径(同文件内多个叶子的 root.uri 相同,不能作 id)。
    id: u.contentFileRel ?? u.root.uri,
    minLon: u.footprint.minLon,
    minLat: u.footprint.minLat,
    maxLon: u.footprint.maxLon,
    maxLat: u.footprint.maxLat,
  }));

  let minLon = Infinity, minLat = Infinity, maxLon = -Infinity, maxLat = -Infinity;
  let totalBytes = 0;
  for (const u of units) {
    if (u.footprint.minLon < minLon) minLon = u.footprint.minLon;
    if (u.footprint.maxLon > maxLon) maxLon = u.footprint.maxLon;
    if (u.footprint.minLat < minLat) minLat = u.footprint.minLat;
    if (u.footprint.maxLat > maxLat) maxLat = u.footprint.maxLat;
    // 叶子 content 字节 = 其 b3dm 文件大小(真实资源体积,供字节裁减比)。
    if (u.contentFileRel) {
      try {
        u.estimatedBytes = statSync(path.join(rootPath, u.contentFileRel)).size;
      } catch {
        // 文件缺失(数据被移动等):保持 0,裁减比按可用文件计。
      }
    }
    totalBytes += u.estimatedBytes;
  }

  const p: Prepared = {
    datasetId,
    totalUnits: units.length,
    footprints,
    bbox: { minLon, minLat, maxLon, maxLat },
    estimatedTotalBytes: totalBytes,
    asset: meta.asset,
    datasetGeometricError: root.geometricError,
    raw: units,
  };
  preparedCache.set(datasetId, p);
  return p;
}

// ---- 请求处理 ----

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
  });
  res.end(text);
}

function datasetVersion(datasetId: string, rootPath: string): string {
  const rootStat = statSync(path.join(rootPath, 'tileset.json'));
  // 版本由根 tileset 的修改时间派生:同一份数据 URL 稳定,更新根文件会自然切换缓存命名空间。
  return `${datasetId}-${Math.floor(rootStat.mtimeMs).toString(36)}`;
}

function getPreloadManifest(datasetId: string, group: string): ReturnType<typeof buildPreloadManifest> {
  if (datasetId === '__all__') {
    const cacheKey = `${datasetId}:${group}`;
    const cached = preloadManifestCache.get(cacheKey);
    if (cached) return cached;
    const manifests = ALL_DATASETS.map((id) => getPreloadManifest(id, group));
    const manifest = {
      datasetId,
      datasetVersion: `composite-${manifests.map((item) => item.datasetVersion).join('-')}`,
      group,
      levels: [...new Set(manifests.flatMap((item) => item.levels))].sort((a, b) => a - b),
      generatedAt: new Date().toISOString(),
      totalCount: manifests.reduce((sum, item) => sum + item.totalCount, 0),
      totalBytes: manifests.reduce((sum, item) => sum + item.totalBytes, 0),
      tiles: manifests.flatMap((item) => item.tiles),
    };
    preloadManifestCache.set(cacheKey, manifest);
    return manifest;
  }
  const rootPath = DATASETS[datasetId];
  if (!rootPath || !existsSync(rootPath)) throw new Error(`未知或不可访问的数据集:${datasetId}`);
  const cacheKey = `${datasetId}:${group}`;
  const cached = preloadManifestCache.get(cacheKey);
  if (cached) return cached;
  const manifest = buildPreloadManifest({
    datasetId,
    datasetVersion: datasetVersion(datasetId, rootPath),
    rootPath,
    baseUrl: `/3dtiles/${encodeURIComponent(datasetId)}/content`,
    group,
  });
  preloadManifestCache.set(cacheKey, manifest);
  return manifest;
}

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function handleRouteCut(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  try {
    const raw = JSON.parse((await readBody(req)).toString('utf8') || '{}');
    const datasetId: string = raw.datasetId ?? DEFAULT_DATASET;
    const route: RoutePoint[] = Array.isArray(raw.route) ? raw.route : [];
    const bufferMeters: number = typeof raw.bufferMeters === 'number' ? raw.bufferMeters : 50;
    const safetyMargin: number = typeof raw.safetyMargin === 'number' ? raw.safetyMargin : 1.3;

    if (route.length === 0) {
      return sendJson(res, 400, { error: 'route 不能为空(route:[lon,lat,alt][])' });
    }

    const prepared = prepare(datasetId);
    const corridor = buildCorridor(route, bufferMeters, safetyMargin);
    const sel = selectCutUnits(corridor, prepared.raw);

    const selectedIds = new Set(sel.selected.map((u) => u.contentFileRel ?? u.root.uri));
    const footprints = prepared.footprints.map((f) => ({
      ...f,
      selected: selectedIds.has(f.id),
    }));

    // 生成 Route Tileset(阶段 3):选中叶子 → Synthetic Root + 扁平叶子 tile。
    // 全不命中时不出 tilesetUrl,前端隐藏三维层。
    let routeTilesetId: string | null = null;
    let tilesetUrl: string | null = null;
    if (sel.selected.length > 0) {
      const generated = buildRouteTileset(sel.selected, {
        contentBaseUrl: `/3dtiles/${datasetId}/content`,
        asset: prepared.asset,
        rootGeometricError: prepared.datasetGeometricError,
        leafMode: true,
      });
      routeTilesetId = randomUUID();
      routeTilesets.set(routeTilesetId, {
        id: routeTilesetId,
        datasetId,
        selectedUnitCount: sel.selected.length,
        tileset: generated.tileset,
      });
      tilesetUrl = `/route-tilesets/${routeTilesetId}/tileset.json`;
    }

    return sendJson(res, 200, {
      datasetId,
      routeTilesetId,
      tilesetUrl,
      cutUnitCount: sel.selected.length,
      selectedCutUnitIds: sel.selected.map((u) => u.contentFileRel ?? u.root.uri),
      bbox: prepared.bbox,
      corridor: {
        route: corridor.route.map((p) => [p.lon, p.lat]),
        outline: corridor.outline.map((p) => [p.lon, p.lat]),
        bufferMeters,
        safetyMargin,
        effectiveBufferMeters: corridor.effectiveBufferMeters,
      },
      footprints,
      stats: {
        totalCount: sel.stats.totalCount,
        selectedCount: sel.stats.selectedCount,
        estimatedTotalBytes: sel.stats.estimatedTotalBytes,
        estimatedSelectedBytes: sel.stats.estimatedSelectedBytes,
        reductionRatio: sel.stats.reductionRatio,
      },
    });
  } catch (e) {
    return sendJson(res, 500, { error: e instanceof Error ? e.message : String(e) });
  }
}

async function serveStatic(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  urlPath: string,
): Promise<void> {
  // /cesium/* → Cesium 构建;其余 → demo/public
  let base: string;
  let rel: string;
  if (urlPath === '/cesium' || urlPath.startsWith('/cesium/')) {
    base = CESIUM_DIR;
    rel = urlPath.slice('/cesium'.length);
  } else {
    base = PUBLIC_DIR;
    rel = urlPath === '/' ? '/index.html' : urlPath;
  }

  // 防目录穿越:解析后必须仍在 base 内。
  const resolved = path.normalize(path.join(base, decodeURIComponent(rel)));
  if (!resolved.startsWith(base + path.sep) && resolved !== base) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  try {
    const abs = existsSync(resolved) && statSync(resolved).isDirectory()
      ? path.join(resolved, 'index.html')
      : resolved;
    const data = await readFile(abs);
    const ext = path.extname(abs).toLowerCase();
    const mime: Record<string, string> = {
      '.html': 'text/html; charset=utf-8',
      '.js': 'text/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.json': 'application/json; charset=utf-8',
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.svg': 'image/svg+xml',
      '.gif': 'image/gif',
      '.woff': 'font/woff',
      '.woff2': 'font/woff2',
      '.wasm': 'application/wasm',
      '.worker': 'text/javascript; charset=utf-8',
      '.md': 'text/plain; charset=utf-8',
    };
    const cache = ext === '.html' || path.basename(abs) === 'service-worker.js' || path.basename(abs) === 'cache-manager.js'
      ? NO_CACHE
      : LONG_CACHE;
    res.writeHead(200, { 'Content-Type': mime[ext] ?? 'application/octet-stream', 'Cache-Control': cache });
    res.end(data);
  } catch {
    res.writeHead(404);
    res.end('Not Found: ' + urlPath);
  }
}

/** 资源 MIME(3D Tiles 资源 b3dm / glb 等走二进制)。 */
function resourceMime(ext: string): string {
  switch (ext.toLowerCase()) {
    case '.json': return 'application/json; charset=utf-8';
    case '.b3dm': case '.glb': case '.bin': case '.gltf': return 'application/octet-stream';
    case '.png': return 'image/png';
    case '.jpg': case '.jpeg': return 'image/jpeg';
    case '.webp': return 'image/webp';
    default: return 'application/octet-stream';
  }
}

/**
 * 数据资源托管:`/3dtiles/{datasetId}/content/{resourcePath}` → 数据集根目录原样映射。
 * Resource Resolver 稳定 URL(CLAUDE.md 约束),b3dm/glb/纹理/external tileset
 * 只此一份,不做任何重写。带目录穿越防护。
 */
async function serveDatasetResource(
  datasetId: string,
  rel: string,
  res: http.ServerResponse,
): Promise<void> {
  const rootPath = DATASETS[datasetId];
  if (!rootPath || !existsSync(rootPath)) {
    res.writeHead(404);
    res.end('Not Found: dataset ' + datasetId);
    return;
  }
  const resolved = path.normalize(path.join(rootPath, decodeURIComponent(rel)));
  if (!resolved.startsWith(rootPath + path.sep)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  try {
    const data = await readFile(resolved);
    res.writeHead(200, { 'Content-Type': resourceMime(path.extname(resolved)), 'Cache-Control': LONG_CACHE });
    res.end(data);
  } catch {
    res.writeHead(404);
    res.end('Not Found: ' + rel);
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const path = url.pathname;

  if (req.method === 'OPTIONS') {
    sendJson(res, 204, {});
    return;
  }
  if (path === '/api/3dtiles/route-cut' && req.method === 'POST') {
    await handleRouteCut(req, res);
    return;
  }
  if (path === '/api/datasets' && req.method === 'GET') {
    sendJson(res, 200, Object.keys(DATASETS).map((id) => ({ id, path: DATASETS[id] })));
    return;
  }
  if (path === '/api/cache/manifest' && req.method === 'GET') {
    try {
      const datasetId = url.searchParams.get('datasetId') ?? DEFAULT_DATASET;
      const group = url.searchParams.get('group') ?? 'L23-L24';
      sendJson(res, 200, getPreloadManifest(datasetId, group));
    } catch (e) {
      sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
    }
    return;
  }
  if (req.method === 'GET') {
    // 复合 Tileset:"全部"一次性加载源(18 个 external tileset 合成 REPLACE 根)。
    if (path === '/all-tilesets/composite/tileset.json') {
      sendJson(res, 200, buildCompositeTileset());
      return;
    }
    // Route Tileset 托管。
    const rtMatch = /^\/route-tilesets\/([^/]+)\/tileset\.json$/.exec(path);
    if (rtMatch) {
      const rec = routeTilesets.get(rtMatch[1]!);
      if (rec) {
        sendJson(res, 200, rec.tileset);
        return;
      }
      res.writeHead(404);
      res.end('Not Found: route tileset ' + rtMatch[1]);
      return;
    }
    // 数据资源托管(Resource Resolver)。
    const resMatch = /^\/3dtiles\/([^/]+)\/content\/(.+)$/.exec(path);
    if (resMatch) {
      await serveDatasetResource(resMatch[1]!, resMatch[2]!, res);
      return;
    }
  }
  await serveStatic(req, res, path);
});

server.listen(PORT, HOST, () => {
  console.log('─'.repeat(52));
  console.log(' 航线裁切演示(逻辑裁切 + 三维模型加载)');
  console.log(`  http://${HOST}:${PORT}/`);
  console.log(`  API  POST /api/3dtiles/route-cut`);
  console.log(`  数据资源: /3dtiles/{datasetId}/content/*`);
  console.log(`  数据集: ${Object.keys(DATASETS).join(', ')}(默认 ${DEFAULT_DATASET})`);
  console.log('─'.repeat(52));
});
