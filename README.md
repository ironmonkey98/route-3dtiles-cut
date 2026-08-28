# 航线裁切 3D Tiles

基于无人机任务航线，对倾斜摄影 3D Tiles 进行逻辑裁切，生成 Cesium 可加载的 Route Tileset。项目保留原始 HLOD 关系，不重新切割 Mesh 或纹理。

## 安装

```bash
npm install
```

## 验证

```bash
npm run typecheck
npm run build
npm test
```

## 启动演示

演示服务需要本地配置真实数据集路径。默认监听 `127.0.0.1:5173`：

```bash
npm run demo
```

也可以使用启动脚本：

```bash
npm run demo:start
```

主要接口：

- `POST /api/3dtiles/route-cut`：按航线和缓冲区生成 Route Tileset。
- `GET /all-tilesets/composite/tileset.json`：加载全部数据集的复合入口。
- `GET /api/cache/manifest`：获取 L23/L24 本地缓存清单。

真实 3D Tiles 数据不包含在仓库中，请通过本地数据目录配置使用。
