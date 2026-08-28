# 3D Tiles L23/L24 持久缓存与 Cesium 按需加载实施方案

## 1. 目标

本方案用于解决以下问题：

- 厦门全量倾斜摄影约 150GB；
- 希望将指定高等级数据（当前约定为 L23/L24）提前下载到本机；
- 页面关闭后再次打开时，优先直接从本地缓存读取，不再重复从远端 HTTP 获取；
- Cesium 仍保持原生 3D Tiles Tile Selection、SSE、LOD、视锥裁剪和 GPU 调度；
- 不允许为了“预缓存”而把全部 L23/L24 一次性加载进 RAM 或 VRAM；
- 第一阶段优先保持纯 Web 架构；
- 当 L23/L24 达到几十 GB 且要求强持久、离线、不可被浏览器清理时，再升级到本地 SSD Tile Cache Agent。

### 核心原则

> **磁盘缓存负责“二次打开不重复下载”，Cesium 运行时缓存负责“当前会话快速显示”。**

禁止将两者混淆。

---

## 2. 第一阶段技术路线

采用：

```text
Remote 3D Tiles Server
        │
        │ 首次下载
        ▼
Service Worker
        │
        ▼
Cache API Persistent Cache
        │
        │ 二次打开命中
        ▼
Cesium3DTileset
        │
        ▼
Cesium Tile Selection / SSE / LOD
        │
        ▼
RAM / GPU Runtime Cache
        │
        ▼
Render
```

### 运行逻辑

首次：

```text
Manifest
  ↓
检查 Storage quota
  ↓
检查本地 Cache
  ↓
缺失 Tile
  ↓
分批下载
  ↓
校验 size/hash
  ↓
Cache API 持久缓存
```

再次打开：

```text
Cesium 请求 Tile
  ↓
Service Worker 拦截
  ↓
Cache.match()
  ├─ HIT  → 本地 Response → Cesium
  └─ MISS → Remote fetch → 写入 Cache → Cesium
```

Cesium 不需要知道资源来自远程还是本地缓存。

---

## 3. 第一阶段边界

### 必须实现

1. Service Worker 注册与更新；
2. 3D Tiles 请求识别；
3. Cache First Tile 请求策略；
4. L23/L24 preload manifest；
5. 预下载管理器；
6. 存储容量检测；
7. Persistent Storage 请求；
8. 缓存版本管理；
9. size/hash 校验；
10. 增量更新；
11. 下载并发控制；
12. 重试和错误恢复；
13. 下载进度和缓存状态接口；
14. 缓存清理接口；
15. Cesium 原生加载兼容；
16. 基础性能与缓存命中率日志。

### 第一阶段不做

- 不把全部 L23/L24 强制加载进 Cesium；
- 不把全部 L23/L24 强制上传 GPU；
- 不做自定义 Tile Selection；
- 不替代 Cesium SSE / LOD；
- 不修改 3D Tiles 数据结构；
- 不使用 localStorage 保存 Tile；
- 不将 IndexedDB 作为二进制 Tile 的主缓存；
- 不实现本地桌面 Agent；
- 不保证浏览器可以永久保存几十 GB 数据。

---

## 4. 关键前提检查

### 4.1 L23/L24 定义

3D Tiles 标准本身不要求存在统一的 L23/L24。

必须确认当前数据生产链中的 L23/L24 属于：

- 目录级别；
- 四叉树层级；
- 自定义 Level 字段；
- URI 命名规则；
- 数据库索引级别；
- 或其他稳定规则。

禁止在未确认规则时直接写死：

```js
if (level === 23 || level === 24)
```

应统一通过 `preload-manifest.json` 描述预缓存集合。

---

## 5. Manifest 设计

推荐服务端生成：

```json
{
  "datasetId": "xiamen",
  "datasetVersion": "2026.08.20",
  "group": "L23-L24",
  "generatedAt": "2026-08-20T00:00:00Z",
  "totalCount": 128000,
  "totalBytes": 18372829123,
  "tiles": [
    {
      "url": "/3dtiles/xiamen/v2026.08.20/a/001.b3dm",
      "level": 23,
      "size": 1837234,
      "hash": "sha256:xxxx"
    },
    {
      "url": "/3dtiles/xiamen/v2026.08.20/a/002.b3dm",
      "level": 24,
      "size": 2845123,
      "hash": "sha256:yyyy"
    }
  ]
}
```

### Manifest 要求

- URL 必须稳定；
- 数据版本必须明确；
- 推荐包含 `size`；
- 推荐包含 SHA-256；
- 必须能计算总 Tile 数量；
- 必须能计算总字节数；
- 支持只生成 L23；
- 支持只生成 L24；
- 支持 L23+L24；
- 后续应支持按区域生成子 Manifest。

---

## 6. 缓存命名

统一：

```text
3dtiles:<datasetId>:<datasetVersion>:<group>
```

例如：

```text
3dtiles:xiamen:2026.08.20:L23-L24
```

禁止：

```text
xiamen-cache
```

长期不变。

---

## 7. Storage 初始化

页面初始化时执行：

```js
async function initStorage() {
  const supported =
    "storage" in navigator &&
    typeof navigator.storage.estimate === "function";

  if (!supported) {
    return {
      supported: false,
      persistent: false,
      usage: null,
      quota: null
    };
  }

  let persistent = false;

  if (typeof navigator.storage.persist === "function") {
    try {
      persistent = await navigator.storage.persist();
    } catch (_) {
      persistent = false;
    }
  }

  const estimate = await navigator.storage.estimate();

  return {
    supported: true,
    persistent,
    usage: estimate.usage ?? 0,
    quota: estimate.quota ?? 0
  };
}
```

### 要求

启动预下载前必须先得到：

```text
usage
quota
manifest.totalBytes
```

计算：

```text
available = quota - usage
required = missingTileBytes
```

若：

```text
available < required + safetyReserve
```

禁止直接开始全量预下载。

---

## 8. 容量安全线

第一版建议：

```text
safetyReserve = max(
    quota * 0.10,
    2GB
)
```

该参数必须可配置，不允许硬编码在业务逻辑中。

判断：

```text
available >= required + safetyReserve
```

才允许执行全量缓存。

否则返回：

```json
{
  "status": "INSUFFICIENT_STORAGE",
  "requiredBytes": 123,
  "availableBytes": 456,
  "recommendedAction": "CACHE_PARTIAL_OR_CLEAR"
}
```

---

## 9. Service Worker 请求策略

### 9.1 只拦截 3D Tiles 静态内容

例如：

```text
.b3dm
.glb
.gltf
.ktx2
.jpg
.jpeg
.png
.webp
.bin
.subtree
```

根据现有数据实际格式调整。

`tileset.json` 不建议默认长期固定缓存，应单独处理。

### 9.2 Cache First

伪代码：

```js
self.addEventListener("fetch", (event) => {
  const request = event.request;

  if (!is3DTileContentRequest(request)) {
    return;
  }

  event.respondWith(handleTileRequest(request));
});

async function handleTileRequest(request) {
  const cache = await caches.open(ACTIVE_TILE_CACHE);

  const cached = await cache.match(request);

  if (cached) {
    return cached;
  }

  const response = await fetch(request);

  if (response.ok) {
    await cache.put(request, response.clone());
  }

  return response;
}
```

### 关键要求

- `cache.put()` 前检查 HTTP 状态；
- 不缓存 401/403/404/500；
- 对 opaque response 做明确策略；
- 请求 URL 必须稳定；
- Cache Key 规则必须统一；
- Query String 是否参与 Key 必须明确；
- 禁止随机 token 出现在资源 URL 中导致缓存 Key 每次变化。

---

## 10. URL 稳定性

推荐：

```text
/3dtiles/xiamen/v2026.08.20/tiles/001.b3dm
```

不推荐：

```text
/tiles/001.b3dm?token=RANDOM_001
/tiles/001.b3dm?token=RANDOM_002
```

如果系统必须鉴权，优先考虑：

- Cookie；
- Authorization Header；
- 稳定版本 URL；
- 或经过统一代理后保持前端 URL 稳定。

必须实际验证：

```text
第一次打开 Tile URL
==
第二次打开 Tile URL
```

---

## 11. Preload Manager

新增独立模块：

```text
src/
  tiles-cache/
    manifest.ts
    storage.ts
    preload-manager.ts
    cache-manager.ts
    hash.ts
    metrics.ts
    constants.ts
  service-worker/
    sw.ts
```

### Preload Manager 职责

- 拉取 Manifest；
- 检查本地已有 Tile；
- 计算 missing list；
- 计算 required bytes；
- 查询 storage quota；
- 分批下载；
- 写 Cache API；
- hash/size 校验；
- 重试失败任务；
- 暂停；
- 恢复；
- 取消；
- 查询进度；
- 输出统计。

---

## 12. 禁止使用 `cache.addAll()` 一次性加载整个 L23/L24

原因：

- 数量可能非常大；
- 一条失败可能影响整批；
- 无法精细控制并发；
- 无法有效显示进度；
- 无法细粒度重试；
- 不利于暂停和恢复；
- 更容易产生瞬时网络压力。

必须使用受控并发队列。

---

## 13. 下载并发

默认：

```text
PRELOAD_CONCURRENCY = 6
```

建议可配置范围：

```text
2 ~ 12
```

禁止默认几十或上百并发。

伪代码：

```js
async function runQueue(items, concurrency) {
  const queue = [...items];

  const workers = Array.from(
    { length: concurrency },
    () => worker(queue)
  );

  await Promise.all(workers);
}
```

---

## 14. 下载优先级

优先：

```text
L23
↓
L24
```

如果 L23 是更低精度、体积更小且覆盖完整城市，则应：

```text
先缓存完整 L23
再缓存 L24
```

这样即使 L24 尚未全部下载，系统仍能较快得到完整基础画面。

如果实际数据定义相反，应按真实数据调整。

不得假设 Level 数字一定代表视觉意义。

---

## 15. 下载状态

每个 Tile：

```ts
type TileCacheStatus =
  | "PENDING"
  | "DOWNLOADING"
  | "CACHED"
  | "FAILED"
  | "INVALID"
  | "SKIPPED";
```

任务：

```ts
type PreloadTaskStatus =
  | "IDLE"
  | "CHECKING"
  | "DOWNLOADING"
  | "PAUSED"
  | "COMPLETED"
  | "PARTIAL"
  | "FAILED"
  | "CANCELLED";
```

---

## 16. 校验

最低要求：

### size 校验

```text
response bytes == manifest.size
```

推荐：

### SHA-256

```text
SHA256(response) == manifest.hash
```

如果 hash 计算造成明显 CPU 压力，允许：

- 预下载阶段校验；
- Cesium 正常运行时不重复校验；
- Manifest 不提供 hash 时仅做 size/HTTP 状态校验。

---

## 17. 重试

推荐：

```text
MAX_RETRIES = 3
```

退避：

```text
1s
2s
4s
```

不要无限重试。

以下错误不应立即自动重复：

```text
401
403
404
```

以下错误可重试：

```text
408
429
5xx
network timeout
connection reset
```

429 应尊重 `Retry-After`。

---

## 18. 暂停与恢复

暂停：

- 不启动新请求；
- 当前正在执行的请求可选择完成；
- 或通过 `AbortController` 中断；
- 已写入 Cache 的内容必须保留。

恢复：

- 重新读取 Manifest；
- 对 Cache 做 `match()`；
- 仅继续 missing Tile。

禁止使用纯内存 task list 作为唯一状态来源。

---

## 19. 增量更新

旧版本：

```text
A hash=a
B hash=b
C hash=c
```

新版本：

```text
A hash=a
B hash=x
C hash=c
D hash=d
```

只需要更新：

```text
B
D
```

推荐流程：

```text
下载新版本 missing/changed
        ↓
全部完成
        ↓
切换 active version
        ↓
异步删除旧版本无用 Cache
```

禁止：

```text
先清空旧版本
再重新下载全部
```

否则网络中断时会失去已有缓存。

---

## 20. Cache 版本切换

维护：

```ts
interface CacheMeta {
  datasetId: string;
  activeVersion: string;
  cacheName: string;
  group: string;
  updatedAt: string;
}
```

元数据可以放 IndexedDB。

说明：

> IndexedDB 只保存元数据、任务状态和索引，不作为 Tile Blob 主缓存。

Tile 主数据仍放 Cache API。

---

## 21. Cesium 配置

Cesium 继续：

```js
const tileset = await Cesium.Cesium3DTileset.fromUrl(url, {
  maximumScreenSpaceError: 16,
  cacheBytes: 1024 * 1024 * 1024,
  maximumCacheOverflowBytes: 512 * 1024 * 1024,
  cullRequestsWhileMoving: true,
  preloadFlightDestinations: true,
  foveatedScreenSpaceError: true
});
```

以上内存值只是 Benchmark 起始配置。

必须根据目标设备调整。

### 严禁

```text
cacheBytes = L23 + L24 总大小
```

Cesium cache 不是持久磁盘缓存。

---

## 22. tileset.json 缓存策略

建议：

### Tile 内容

```text
b3dm / glb / texture
```

走长期版本缓存。

### tileset.json

两种方案：

#### 方案 A：版本 URL

```text
/xiamen/v2026.08.20/tileset.json
```

可长期缓存。

#### 方案 B：固定 URL

```text
/xiamen/tileset.json
```

使用短缓存或 revalidate。

不得让旧 `tileset.json` 长期指向已经失效的数据版本。

---

## 23. 用户接口

最少提供以下 API/方法：

```ts
getCacheStatus()
startPreload(group)
pausePreload()
resumePreload()
cancelPreload()
clearCurrentDatasetCache()
clearAll3DTilesCache()
getStorageEstimate()
getCacheMetrics()
```

---

## 24. 状态返回示例

```json
{
  "datasetId": "xiamen",
  "version": "2026.08.20",
  "group": "L23-L24",
  "status": "DOWNLOADING",
  "totalTiles": 100000,
  "cachedTiles": 41200,
  "failedTiles": 18,
  "totalBytes": 21000000000,
  "cachedBytes": 8300000000,
  "progress": 0.395,
  "usage": 9500000000,
  "quota": 55000000000,
  "persistent": true
}
```

---

## 25. Metrics

至少记录：

```text
cache_hit_count
cache_miss_count
cache_hit_ratio

preload_total_tiles
preload_completed_tiles
preload_failed_tiles

preload_total_bytes
preload_downloaded_bytes

preload_duration

remote_bytes
local_cache_bytes

storage_usage
storage_quota
storage_persistent
```

---

## 26. 二次打开性能测试

必须固定：

- 同一台电脑；
- 同一浏览器；
- 同一 Cesium 版本；
- 同一视角；
- 同一 tileset；
- 同一 SSE；
- 同一相机路径。

分别测试：

### Case A：空缓存

记录：

```text
首屏时间
达到高清时间
HTTP远端请求数
远端传输字节数
GPU峰值
RAM峰值
```

### Case B：L23/L24 已缓存

记录相同指标。

重点验收：

```text
远端 Tile HTTP 请求显著降低
本地 cache hit 明显增加
高清显示时间明显缩短
```

---

## 27. 功能测试用例

### TC01：首次缓存

- 空 Cache；
- 启动 L23 preload；
- 完成；
- 页面关闭；
- 再打开；
- 检查 Tile 能从 Cache 返回。

### TC02：部分缓存恢复

- 下载 30%；
- 关闭页面；
- 再打开；
- 应只下载剩余部分。

### TC03：断网二次打开

- 完整缓存 L23；
- 断网；
- 打开系统；
- 已缓存区域应可加载。

### TC04：Quota 不足

- 模拟 required > available；
- 系统不能继续无脑下载；
- 返回明确状态。

### TC05：数据升级

- V1 已缓存；
- 服务端发布 V2；
- 仅下载新增/变化 Tile；
- 切换后删除 V1 过期内容。

### TC06：缓存损坏

- 模拟 size/hash 不一致；
- 标记 INVALID；
- 重新拉取。

### TC07：鉴权变化

- 页面重开；
- 确认资源 URL 仍稳定；
- 缓存命中不因 token 改变而失效。

### TC08：Service Worker 更新

- 更新 SW；
- 不得误删当前有效大容量 Tile Cache。

### TC09：Cesium 原生调度

- 预缓存完成后；
- Cesium 仍只把当前需要 Tile 上传 GPU；
- 不得出现“缓存即全加载”。

---

## 28. 验收标准

### 必须满足

1. L23/L24 可以独立生成 Manifest；
2. 可以主动开始预下载；
3. 页面关闭后 Cache 仍存在；
4. 再次打开可命中本地 Cache；
5. Cache HIT 时不访问远端 Tile 服务；
6. Cesium 无需改写 Tile Selection；
7. 不把预缓存数据全量放入 RAM/VRAM；
8. 下载支持暂停/恢复；
9. 下载失败支持重试；
10. 存储不足有明确降级；
11. 数据版本更新支持增量；
12. 能查看当前缓存大小；
13. 能清理指定数据集缓存；
14. 有缓存命中率统计。

---

## 29. 性能验收建议

第一阶段不要预设不现实的固定百分比。

应建立以下基线：

```text
Cold Start
vs
Warm Start
```

目标至少证明：

- Warm Start 的远端 Tile 数据量明显下降；
- Warm Start 达到目标高清 LOD 的时间明显缩短；
- Cache HIT Tile 不重复走公网；
- GPU 内存不会因为预缓存总量增加而线性增长；
- 浏览器主线程不会因为 preload 明显卡顿。

---

## 30. 风险

### 风险 1：L23/L24 体积过大

如果达到几十 GB：

浏览器 Cache API 可以工作，但不应作为唯一强持久方案。

### 风险 2：浏览器自动清理

即使申请 persistent storage，也不能把浏览器当作绝对可靠的永久文件系统。

### 风险 3：URL 不稳定

动态 query token 会严重降低缓存复用能力。

### 风险 4：Service Worker Scope 不正确

如果 SW scope 不覆盖 Tile URL，则无法拦截。

### 风险 5：跨域

Tile 如果来自其他 Origin：

- Service Worker 只能控制自己 scope 下的请求；
- 推荐通过同源代理统一 Tile URL；
- 必须正确处理 CORS。

### 风险 6：Cache API 不遵循普通 HTTP Cache 语义

不要假设 Cache API 自动按 `Cache-Control` 过期。

Cache 版本、更新、删除由应用自己管理。

---

## 31. 什么时候升级本地 SSD Tile Cache Agent

满足以下任意两项时，进入第二阶段评估：

- L23/L24 > 20~30GB；
- 固定指挥中心工作站；
- 要求真正离线；
- 要求缓存必须长期存在；
- 不允许浏览器自动删除；
- 需要明确指定 SSD 目录；
- 需要多浏览器/多页面共享；
- 需要缓存几十到上百 GB；
- 需要断点续传和完整磁盘管理。

升级架构：

```text
Cesium
  ↓
http://127.0.0.1:<port>
  ↓
Local Tile Cache Agent
  ├─ HIT  → SSD
  └─ MISS → Remote Server → SSD → Response
```

第一阶段代码设计时要保证未来可替换数据源，不要把 Cache API 写死到 Cesium 业务代码中。

---

## 32. 推荐抽象接口

```ts
interface TileCacheBackend {
  has(request: Request): Promise<boolean>;
  get(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
  remove(request: Request): Promise<void>;
  getUsage(): Promise<number>;
  clear(datasetId: string, version?: string): Promise<void>;
}
```

第一阶段：

```text
CacheApiBackend
```

第二阶段：

```text
LocalAgentBackend
```

这样 Cesium 与 Preload Manager 都无需重写。

---

## 33. 实施顺序

### Phase 0：数据调查

- 统计 L23 Tile 数量；
- 统计 L23 总 GB；
- 统计 L24 Tile 数量；
- 统计 L24 总 GB；
- 确认 L23/L24 定义；
- 确认资源 URL 是否稳定；
- 确认是否跨域；
- 确认当前 Cesium 版本；
- 确认目标浏览器版本。

### Phase 1：最小 Cache POC

只实现：

```text
Service Worker
Cache First
1 个 Tile 缓存
页面重开命中
```

必须先证明：

```text
第二次不访问远端服务器
```

再继续。

### Phase 2：Manifest + Preload

实现：

```text
manifest
storage estimate
persist
queue
progress
retry
```

### Phase 3：版本与增量

实现：

```text
hash
version
delta update
cache cleanup
```

### Phase 4：Cesium 集成测试

验证：

```text
cache hit
SSE
GPU
RAM
cold/warm start
```

### Phase 5：生产化

加入：

```text
metrics
logs
UI
error handling
release strategy
```

---

## 34. CodeS/Codex 执行要求

开始编码前：

1. 读取当前项目：
   - `claude.md`
   - `agent.md`
   - `CHANGELOG.md`
   - `README.md`
2. 确认框架、构建方式和 Cesium 版本；
3. 确认现有 Service Worker/PWA 配置；
4. 确认 Tile URL 和鉴权方式；
5. 不假设目录；
6. 不引入大型第三方依赖，除非项目已有；
7. 优先原生 Web API；
8. 只做本方案相关改动；
9. 修改后必须运行现有测试；
10. 如果没有测试，至少新增针对缓存层的单元测试；
11. 最终输出修改文件、测试结果和剩余风险。

---

## 35. 禁止事项

禁止：

```text
启动时强制让 Cesium 显示整个厦门 L23/L24
```

禁止：

```text
通过自动飞 Camera 的方式预缓存
```

禁止：

```text
把全部高精度数据常驻 GPU
```

禁止：

```text
把几十GB Tile Blob 放 localStorage
```

禁止：

```text
忽略 Storage quota
```

禁止：

```text
缓存 key 使用随机 token URL
```

禁止：

```text
数据升级先删除全部旧缓存
```

禁止：

```text
在 Service Worker 中吞掉所有网络错误而不记录
```

禁止：

```text
把 Cache API 与 Cesium 业务逻辑强耦合
```

---

## 36. 最终目标

第一阶段完成后，应形成以下能力：

```text
厦门 150GB 3D Tiles
        │
        ├── 服务端完整保存
        │
        └── L23/L24 Manifest
                  │
                  ▼
          浏览器首次预下载
                  │
                  ▼
          Persistent Tile Cache
                  │
          ┌───────┴────────┐
          │                │
      二次打开          首次缺失
          │                │
          ▼                ▼
       Cache HIT        Remote HTTP
          │                │
          └───────┬────────┘
                  ▼
               Cesium
                  │
           原生 Tile Selection
                  │
                  ▼
              RAM / GPU
                  │
                  ▼
               Render
```

最终技术原则：

> **预下载 ≠ 预渲染。**

> **持久缓存 ≠ GPU 缓存。**

> **Cache API 负责避免重复下载，Cesium 负责决定当前真正需要显示哪些 Tile。**

> **第一阶段先证明浏览器持久缓存方案有效；只有在容量和可靠性达到浏览器边界时，才升级到本地 SSD Tile Cache Agent。**
