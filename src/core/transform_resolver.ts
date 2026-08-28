/**
 * transform_resolver —— 3D Tiles 累计变换(核心地基模块,必须最先测试)。
 *
 * 关键正确性约束(来自 spec,禁止凭经验):
 * - 矩阵为 **列主序 4×4**,与 3D Tiles `transform` 数组及 Cesium `Matrix4` 一致。
 * - 节点局部 transform 把该节点局部坐标映射到**父节点坐标系**;
 *   世界变换 = 父节点世界变换 × 局部变换,即 `world = parentWorld × local`。
 * - 把一棵子树提升为 Cut Unit Root 时,其新 transform 就是该子树根节点
 *   相对数据集全局坐标系的**累计变换**;子树下方 children 的局部 transform 不变。
 *
 * 本模块为纯函数 / 无副作用,独立于解析与生成,便于单元测试锁定顺序。
 */

import type { Mat4, TileNode } from './types';

/** 单位矩阵(列主序)。 */
export function identity(): Mat4 {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
}

/**
 * 矩阵乘法,返回 A × B(列主序)。
 * 约定:元素 (row r, col c) 位于索引 c*4 + r。
 * (C = A·B): C[c*4+r] = Σ_k A[k*4+r] · B[c*4+k]。
 */
export function multiply(A: Mat4, B: Mat4): Mat4 {
  const out = new Array<number>(16).fill(0);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      let s = 0;
      for (let k = 0; k < 4; k++) s += A[k * 4 + r]! * B[c * 4 + k]!;
      out[c * 4 + r] = s;
    }
  }
  return out as Mat4;
}

/** 矩阵作用到点(x, y, z, w=1),返回变换后的 (x, y, z)。 */
export function applyToPoint(M: Mat4, p: [number, number, number]): [number, number, number] {
  const [x, y, z] = p;
  return [
    M[0] * x + M[4] * y + M[8] * z + M[12],
    M[1] * x + M[5] * y + M[9] * z + M[13],
    M[2] * x + M[6] * y + M[10] * z + M[14],
  ];
}

/**
 * 仿射矩阵求逆(列主序)。
 * 任意仿射 4×4 = [A t; 0 1](A 为上 3×3,含旋转/缩放/切变;t 为平移)。
 * 逆 = [A⁻¹  -A⁻¹·t; 0 1]。A 奇异时抛错。
 * 用途:route tileset 生成时,把"累计世界变换 W 与块文件内部根变换 T_local"
 * 解耦成引用节点变换 `W × T_local⁻¹`,避免双重变换。
 */
export function invertAffine(M: Mat4): Mat4 {
  // 上 3×3 A,列主序取列:col0=(M0,M1,M2) col1=(M4,M5,M6) col2=(M8,M9,M10)
  const a00 = M[0]!, a01 = M[4]!, a02 = M[8]!;
  const a10 = M[1]!, a11 = M[5]!, a12 = M[9]!;
  const a20 = M[2]!, a21 = M[6]!, a22 = M[10]!;
  const det =
    a00 * (a11 * a22 - a12 * a21) -
    a01 * (a10 * a22 - a12 * a20) +
    a02 * (a10 * a21 - a11 * a20);
  if (Math.abs(det) < 1e-12) throw new Error('invertAffine: 矩阵奇异,无法求逆');
  const id = 1 / det;
  // A⁻¹(adjugate/det)。
  const b00 = (a11 * a22 - a12 * a21) * id;
  const b01 = (a02 * a21 - a01 * a22) * id;
  const b02 = (a01 * a12 - a02 * a11) * id;
  const b10 = (a12 * a20 - a10 * a22) * id;
  const b11 = (a00 * a22 - a02 * a20) * id;
  const b12 = (a02 * a10 - a00 * a12) * id;
  const b20 = (a10 * a21 - a11 * a20) * id;
  const b21 = (a01 * a20 - a00 * a21) * id;
  const b22 = (a00 * a11 - a01 * a10) * id;
  // -A⁻¹·t
  const t0 = M[12]!, t1 = M[13]!, t2 = M[14]!;
  return [
    b00, b10, b20, 0,
    b01, b11, b21, 0,
    b02, b12, b22, 0,
    -(b00 * t0 + b01 * t1 + b02 * t2),
    -(b10 * t0 + b11 * t1 + b12 * t2),
    -(b20 * t0 + b21 * t1 + b22 * t2),
    1,
  ];
}

/**
 * 计算单个节点相对其父节点累计变换的世界变换。
 * @param local 节点自身的局部 transform(可空,空则为单位矩阵)
 * @param parentWorld 父节点的世界变换
 * @returns 节点的世界变换 = parentWorld × local
 */
export function accumulate(local: Mat4 | null, parentWorld: Mat4): Mat4 {
  if (!local) return parentWorld;
  return multiply(parentWorld, local);
}

/**
 * 遍历整棵树,为每个节点计算并返回世界(累计)变换。
 * 根节点的世界变换 = 根自身的 transform(无则单位矩阵)。
 * @returns Map<节点, 该节点世界变换>
 */
export function resolveTree(root: TileNode): Map<TileNode, Mat4> {
  const result = new Map<TileNode, Mat4>();
  const stack: Array<{ node: TileNode; parentWorld: Mat4 }> = [
    { node: root, parentWorld: identity() },
  ];
  while (stack.length) {
    const { node, parentWorld } = stack.pop()!;
    const world = accumulate(node.transform, parentWorld);
    result.set(node, world);
    for (const child of node.children) stack.push({ node: child, parentWorld: world });
  }
  return result;
}
