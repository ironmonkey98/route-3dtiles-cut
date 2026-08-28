/**
 * testutils —— 仅测试用的矩阵构造工具(列主序 4×4)。
 *
 * 这些是单测夹具,不属于生产模块职责,故独立于 transform_resolver,
 * 供 transform_resolver / bounding_volume_resolver 两个测试文件共用,避免重复定义。
 */

import type { Mat4 } from './types';

/** 列主序平移矩阵。 */
export function translation(tx: number, ty: number, tz: number): Mat4 {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, tx, ty, tz, 1];
}

/** 列主序绕 Z 轴旋转(弧度)。 */
export function rotZ(theta: number): Mat4 {
  const c = Math.cos(theta), s = Math.sin(theta);
  return [c, s, 0, 0, -s, c, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
}

/** 列主序缩放。 */
export function scale(sx: number, sy: number, sz: number): Mat4 {
  return [sx, 0, 0, 0, 0, sy, 0, 0, 0, 0, sz, 0, 0, 0, 0, 1];
}
