# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## 仓库性质（重要）

本仓库以 `基于无人机航线的倾斜摄影3DTiles快速裁切与按需加载说明.docx`（技术方案说明书 V1.0，2026-08-18）为唯一设计依据。已按文档实现并验证第一版核心逻辑模块（`src/core/`：transform_resolver / bounding_volume_resolver / tileset_parser / cut_unit_builder / spatial_index / route_corridor / tile_selector，各含单元测试）。

可运行入口：
- `npm test`（vitest 全量单元测试）、`npm run typecheck`（tsc --noEmit）、`npm run build`。
- `npm run demo`：启动**本仓库独立演示页**（纯 Node http，无第三方 web 框架）→ 访问 http://localhost:5173/，查看"航线自动规划 → 走廊 → Cut Unit 命中"的地理裁切效果（默认数据集五缘湾，可切湖里分局）。演示页只做地理裁切效果展示，不加载 b3dm 三维模型。

实现前先阅读该 docx（可用 unzip 解压后读取 `word/document.xml`，或 `docx` 技能）。实现应严格遵循文档中的架构与约束，不要臆造文档未定义的模块或接口。

## 项目目标

将倾斜摄影 3D Tiles 的加载方式从"按大片区域加载"改为"由无人机任务航线决定本次允许加载的数据范围"。在不重新切割 Mesh、不重做纹理、不重产数据的前提下，显著降低前端（Cesium）加载压力。

## 核心架构：逻辑裁切（第一版）

关键技术路线：**航线 Corridor + Cut Unit 空间索引 + Synthetic Tileset**。分两个阶段：

1. **一次性预处理**（数据导入平台时执行一次）：解析原始 Tileset → 构建 Cut Unit → 建立空间索引（R-Tree / PostGIS / SQLite RTree）。
2. **任务快速裁切**（每次无人机任务）：航线 → Corridor → 查空间索引得候选 Cut Unit → 生成 Route `tileset.json`。**此阶段不扫描模型文件**，主要计算量很小。

## 关键概念

- **Cut Unit**：可独立引用、并完整保留内部 HLOD 关系的**局部子树**（如原树中的 A1、B2），是第一阶段的最小选择单元。子树内部的 LOD / refine / content 关系不变。
- **Synthetic Root**：Route Tileset 的新根节点，只负责组织所选 Cut Unit，**不含覆盖原区域的大范围 content**——避免父级 root content 仍加载整个区域低精度模型。
- **External Tileset 引用（Tileset of Tilesets）**：Cut Unit 组织为可独立引用的 Tileset，由 Route Tileset 通过 URI 引用。B3DM / GLB / 纹理只保留一份，在线系统下只增加轻量 JSON。

## 必须遵守的正确性约束（实现时的高风险点）

- **Transform 累计**：内部子树提升为 Cut Unit Root 后，不能原样复制局部 transform，须计算相对数据集全局坐标系的**累计变换** `newTransform = T0 × T1 × T2`；子树下方 children 的局部 transform 保持不变。矩阵乘法顺序须严格按 3D Tiles 规范及所用矩阵库的行/列主序实现，**禁止凭经验处理**。`transform_resolver` 须独立成模块并做单元测试（无 transform / 单层 / 多层 / 旋转 / 平移 / 缩放）。
- **禁止直接摘取叶 Tile**：Tile 的 transform、boundingVolume、geometricError、refine 及父子 HLOD 关系共同决定运行时选择；任意摘叶重拼会导致位置偏移、LOD 跳变、重复显示、父级 content 误加载。只能以完整子树为单元。
- **Bounding Volume 三种都要支持**：`region`（地理范围，单独处理，不重复施加局部 OBB transform）、`box`（解析 OBB 角点 + 累计世界变换）、`sphere`（中心施加世界变换，有 scale 时半径保守扩大）。
- **坐标系统**：航线用 WGS84 经纬度，但米级 Buffer 不能直接在经纬度角度上计算。局部任务转 **Local ENU**，较大范围用 **UTM 分区**。流程：`WGS84 Route → Local ENU → Buffer(米) → Spatial Intersection`。
- **保守选择原则**："允许多选、禁止漏选"。不做高成本精确 3D 布尔相交，把不同 Bounding Volume 转成保守 2D 范围供 R-Tree 查询 + Polygon 相交过滤。高度**不作为严格删除条件**（避免建筑立面 / 桥梁 / 高架被误删）。
- **Safety Margin**：实际筛选范围应略大于业务 Buffer（如业务 100m，先以 120–150m 验证），最终值依相机 FOV、云台角度、建筑高度与缺块测试确定，不凭经验固定。
- **资源 URI**：目录层级变化后原 `content.uri` 相对基准会失效。实现统一 **Resource Resolver**，不直接拼接多层 `../../`。推荐稳定 URL 形式：`/3dtiles/{datasetId}/content/{resourcePath}`。
- **Implicit Tiling（3D Tiles 1.1）**：第一版**识别并标记**为专用适配类型，**不动态改写** `.subtree` availability。第一版完整支持显式 Tileset + External Tileset。

## 建议的模块划分（见文档第 14 节）

`transform_resolver` 与 `bounding_volume_resolver` 是两个独立基础模块，**优先完成并测试**；不要把所有处理逻辑集中在单一脚本中。其余：`tileset_parser`、`cut_unit_builder`、`spatial_index`、`route_corridor`、`tile_selector`、`tileset_generator`、`tileset_validator`、`route_cut_service`。

## 对外 API（文档第 13 节）

`POST /api/3dtiles/route-cut`，请求含 `datasetId`、`route`（`[lon,lat,alt]` 数组）、`bufferMeters`；响应含 `routeTilesetId`、`tilesetUrl`、`cutUnitCount`、`estimatedSelectedBytes`、`reductionRatio`。

## 验证标准（不要以"能显示"为通过）

须同时验证**几何正确性**与**真实性能收益**：
- 几何：原 Tileset 与 Route Tileset 同视角叠加，水平位置 / 高度 / 旋转一致；LOD 无跳变 / 闪烁 / 重复；航线边缘无明显缺块；所有 content URI 可访问；含 transform / region / box / sphere / External Tileset 的样例均通过。
- 性能：同数据 / 同航线 / 同环境（电脑、浏览器、Cesium 参数、相机路径）对比首次可见时间、Tile 请求数、RAM、VRAM、FPS。

## 实施阶段（文档第 17 节）

1. 数据探查：解析真实 tileset.json，统计深度 / Bounding Volume / Transform / 父级 content / External / Implicit 结构 → 确认适用显式 Cut Unit 路线。
2. 最小原型：Parser + Transform + Bounding Volume + Cut Unit + Route Corridor，输入航线得 Selected Cut Units。
3. Tileset 生成：Synthetic Root / External Tileset + URI 处理，Cesium 可正确显示。
4. 性能测试：完整数据 vs Route Tileset 统一 Benchmark。
5. 参数固化：Cut Unit 尺度（实测 50 / 100 / 150 / 200m）、Buffer、Safety Margin。

后续演进（非第一版）：Mesh 物理裁切（仅在 Cut Unit 已足够细仍不满足时考虑）。
~~航线分段 + 滑动窗口~~ 已按用户决策标为不采用：一次任务直接显示航带内命中的所有最深叶子（见 `cut_unit_builder.buildDeepestLeafUnits` 与 `tileset_generator` 的 leafMode，第一版已实现并验证）。
