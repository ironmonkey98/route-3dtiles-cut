import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { identity, multiply, applyToPoint, accumulate, invertAffine, resolveTree } from './transform_resolver';
import { ecefToGeodetic } from './geo';
import { translation, rotZ, scale } from './testutils';
import type { Mat4, TileNode } from './types';

/** 构造最小 TileNode(仅测试用)。 */
function node(transform: Mat4 | null, children: TileNode[] = []): TileNode {
  return {
    uri: 'n',
    transform,
    boundingVolume: { type: 'sphere', sphere: [0, 0, 0, 0] },
    geometricError: 0,
    refine: 'REPLACE',
    hasContent: false,
    children,
    isExternal: false,
  };
}

/** 向量近似相等断言(逐分量)。precision: toBeCloseTo 精度位数。 */
function expectVec(actual: number[], expected: number[], precision = 9): void {
  expect(actual).toHaveLength(expected.length);
  for (let i = 0; i < expected.length; i++) {
    expect(actual[i]!).toBeCloseTo(expected[i]!, precision);
  }
}

describe('transform_resolver', () => {
  it('identity 为单位矩阵', () => {
    expect(applyToPoint(identity(), [3, 4, 5])).toEqual([3, 4, 5]);
  });

  it('无 transform(空)→ 世界 = 父世界', () => {
    const w = accumulate(null, translation(10, 0, 0));
    expect(applyToPoint(w, [1, 0, 0])).toEqual([11, 0, 0]);
  });

  it('单层平移', () => {
    const w = accumulate(translation(1, 2, 3), identity());
    expect(applyToPoint(w, [0, 0, 0])).toEqual([1, 2, 3]);
    expect(applyToPoint(w, [5, 5, 5])).toEqual([6, 7, 8]);
  });

  it('单层绕 Z 旋转 90°(列主序方向正确)', () => {
    const w = accumulate(rotZ(Math.PI / 2), identity());
    // (1,0,0) → (0,1,0);(0,1,0) → (−1,0,0)
    expectVec(applyToPoint(w, [1, 0, 0]), [0, 1, 0]);
    expectVec(applyToPoint(w, [0, 1, 0]), [-1, 0, 0]);
  });

  it('缩放', () => {
    const w = accumulate(scale(2, 3, 4), identity());
    expectVec(applyToPoint(w, [1, 1, 1]), [2, 3, 4]);
  });

  it('multiply 满足结合律且非交换(验证乘序敏感)', () => {
    const T = translation(10, 0, 0);
    const R = rotZ(Math.PI / 2);
    const AB = multiply(T, R);
    const BA = multiply(R, T);
    // T·R 与 R·T 不同 → 乘序错误会立刻暴露
    expect(AB).not.toEqual(BA);
    // T·R: 先绕原点旋转再平移。(1,0,0)→ 旋转 (0,1,0) → 平移 (10,1,0)
    expectVec(applyToPoint(AB, [1, 0, 0]), [10, 1, 0]);
  });

  it('三层累计: 平移→旋转→局部平移,世界点正确', () => {
    const root = node(translation(10, 0, 0), [
      node(rotZ(Math.PI / 2), [node(translation(0, 5, 0))]),
    ]);
    const worlds = resolveTree(root);
    // 孙节点世界 = T(10,0,0) × R_z(90) × T(0,5,0)
    // 局部点 (1,0,0) → T(0,5,0)→(1,5,0) → R_z90→(−5,1,0) → T(10,0,0)→(5,1,0)
    const grandchild = root.children[0]!.children[0]!;
    const w = worlds.get(grandchild)!;
    expectVec(applyToPoint(w, [1, 0, 0]), [5, 1, 0]);
  });

  it('resolveTree 根节点世界 = 根自身 transform', () => {
    const root = node(translation(7, 8, 9));
    const worlds = resolveTree(root);
    expectVec(applyToPoint(worlds.get(root)!, [0, 0, 0]), [7, 8, 9]);
  });

  it('invertAffine 单位阵求逆仍为单位阵', () => {
    const inv = invertAffine(identity());
    expectVec(inv, identity());
  });

  it('invertAffine 平移求逆 = 反向平移', () => {
    const T = translation(10, -5, 3);
    const inv = invertAffine(T);
    expectVec(applyToPoint(inv, [10, -5, 3]), [0, 0, 0]);
    // M⁻¹ × M = I
    expectVec(multiply(inv, T), identity());
  });

  it('invertAffine 旋转求逆 = 反向旋转(矩阵与其逆相乘 = I)', () => {
    const R = rotZ(Math.PI / 3);
    const inv = invertAffine(R);
    expectVec(multiply(inv, R), identity());
    expectVec(multiply(R, inv), identity());
    // 任取一点,往返恢复原坐标
    const p: [number, number, number] = [3, -4, 7];
    expectVec(applyToPoint(inv, applyToPoint(R, p)), p);
  });

  it('invertAffine 缩放求逆 = 倒数缩放', () => {
    const S = scale(2, 3, 4);
    const inv = invertAffine(S);
    expectVec(multiply(inv, S), identity());
    expectVec(applyToPoint(inv, [2, 6, 12]), [1, 2, 3]);
  });

  it('invertAffine 复合(平移×旋转×缩放):积为单位阵,点往返恢复', () => {
    const M = multiply(multiply(translation(100, 200, 300), rotZ(Math.PI / 4)), scale(0.5, 2, 1));
    const inv = invertAffine(M);
    expectVec(multiply(inv, M), identity(), 7);
    expectVec(multiply(M, inv), identity(), 7);
    const p: [number, number, number] = [17, -3, 42];
    expectVec(applyToPoint(inv, applyToPoint(M, p)), p, 7);
  });

  it('invertAffine 奇异矩阵抛错', () => {
    const S = scale(1, 0, 1); // 中轴缩放为 0 → 奇异
    expect(() => invertAffine(S)).toThrow();
  });

  describe('真数据回归(同安大桥,数据缺失则跳过)', () => {
    const rootPath =
      '/Users/yehong/同安大桥跨海段模型文件20260709/terra_b3dms/tileset.json';
    it.skipIf(!fs.existsSync(rootPath))(
      '首块 box 中心世界坐标落回正确经纬度(24.64,118.17 附近)',
      () => {
        const base = path.dirname(rootPath);
        const root = JSON.parse(fs.readFileSync(rootPath, 'utf-8')).root;
        const child = root.children[0]!;
        const sub = JSON.parse(
          fs.readFileSync(path.join(base, child.content.uri), 'utf-8'),
        ).root;
        const T: Mat4 = sub.transform!;
        const b = sub.boundingVolume.box!;
        const c = ecefToGeodetic(...applyToPoint(T, [b[0], b[1], b[2]]));
        // 经 Cesium.Matrix4 独立交叉验证:child[0] 世界中心 = (24.639316, 118.173440)。
        // 窗口覆盖首块真实位置,同时能明显偏离时报警(防累计 transform / geo 回归)。
        expect(c.lat).toBeGreaterThan(24.63);
        expect(c.lat).toBeLessThan(24.645);
        expect(c.lon).toBeGreaterThan(118.165);
        expect(c.lon).toBeLessThan(118.18);
      },
    );
  });
});
