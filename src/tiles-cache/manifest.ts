/**
 * 预缓存 manifest 的生成规则。
 *
 * L23/L24 不是 3D Tiles 标准字段,这里仅从资源文件名中的 `_L<number>_`
 * 推断候选层级；最终预缓存集合由 group/levels 参数决定,不把层级逻辑写死在 Cesium 加载器里。
 */
import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';

export const PRELOAD_EXTENSIONS = new Set(['.b3dm', '.glb', '.gltf', '.ktx2', '.jpg', '.jpeg', '.png', '.webp', '.bin', '.subtree']);

export interface ManifestTile {
  url: string;
  level: number;
  size: number;
  hash?: string;
  relativePath: string;
}

export interface PreloadManifest {
  datasetId: string;
  datasetVersion: string;
  group: string;
  levels: number[];
  generatedAt: string;
  totalCount: number;
  totalBytes: number;
  tiles: ManifestTile[];
}

export function parseLevels(group: string): number[] {
  const levels = group.match(/\d+/g)?.map(Number).filter(Number.isInteger) ?? [];
  if (!levels.length || !/^L\d+(?:-L\d+)*$/i.test(group)) {
    throw new Error(`非法缓存分组:${group},示例:L23、L23-L24`);
  }
  return [...new Set(levels)].sort((a, b) => a - b);
}

export function inferLevel(relativePath: string): number | null {
  const match = /(?:^|[_\-/])L(\d+)(?:[_\-.\/]|$)/i.exec(relativePath);
  return match ? Number(match[1]) : null;
}

function walkFiles(rootPath: string, currentPath = rootPath): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(currentPath, { withFileTypes: true })) {
    const absolute = path.join(currentPath, entry.name);
    if (entry.isDirectory()) files.push(...walkFiles(rootPath, absolute));
    else files.push(path.relative(rootPath, absolute).split(path.sep).join('/'));
  }
  return files;
}

export function buildPreloadManifest(options: {
  datasetId: string;
  datasetVersion: string;
  rootPath: string;
  baseUrl: string;
  group: string;
  generatedAt?: string;
}): PreloadManifest {
  const levels = parseLevels(options.group);
  const tiles: ManifestTile[] = [];
  for (const relativePath of walkFiles(options.rootPath).sort()) {
    const ext = path.extname(relativePath).toLowerCase();
    if (!PRELOAD_EXTENSIONS.has(ext)) continue;
    const level = inferLevel(relativePath);
    if (level === null || !levels.includes(level)) continue;
    const size = statSync(path.join(options.rootPath, relativePath)).size;
    tiles.push({
      url: `${options.baseUrl}/${relativePath.split('/').map(encodeURIComponent).join('/')}`,
      level,
      size,
      relativePath,
    });
  }
  tiles.sort((a, b) => a.level - b.level || a.relativePath.localeCompare(b.relativePath));
  return {
    datasetId: options.datasetId,
    datasetVersion: options.datasetVersion,
    group: options.group,
    levels,
    generatedAt: options.generatedAt ?? new Date().toISOString(),
    totalCount: tiles.length,
    totalBytes: tiles.reduce((sum, tile) => sum + tile.size, 0),
    tiles,
  };
}
