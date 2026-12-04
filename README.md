# MockGPS · 本地模拟定位器

把自己伪装成一台"位置设备"：持续对外提供**当前经纬度**，带地图可视化、鼠标定位、Excel 轨迹回放，
并给**你自己的其他项目**提供简单可靠的接入接口。

- 后端：Node 24 + TypeScript（原生 type-stripping，零构建）+ Fastify 5 + ws
- 前端：Svelte 5 (runes) + Vite + Leaflet
- 存储：`data/*.json`（无数据库）
- 空闲内存约 80MB，空闲 CPU ≈ 0（无订阅者时自动停表）

> 📘 **启动与部署（含环境要求、生产运行、局域网/手机访问、Docker/systemd、故障排查）见 [启动与部署.md](启动与部署.md)**

---

## 快速开始

```bash
npm install
npm run dev
```

- 前端开发服务器：<http://127.0.0.1:5180>
- 后端 API：<http://127.0.0.1:8787/api/v1>

生产模式（单端口，后端直接托管前端产物）：

```bash
npm run serve          # = npm run build && node server/src/main.ts
# 打开 http://127.0.0.1:8787
```

其他命令：

| 命令 | 作用 |
| --- | --- |
| `npm test` | 后端单元 + API 测试（62 项，`node --test`） |
| `npm run test:e2e` | 真实浏览器端到端验证（24 项断言，含瓦片真实性检测） |
| `npm run verify:tiles` | **像素级**瓦片验证（截取地图区域、解码 PNG、统计色数/边缘/亮度） |
| `npm run verify:warn` | 验证选到失效源时会弹出提示 |
| `npm run verify:nav` | 验证导航（地址搜索 → 规划 → 模拟）与录制调速 |
| `npm run verify:pick` | 验证地图选点（点地图 → 反查路名 → 自动规划） |
| `npm run typecheck` | server `tsc --noEmit` + web `svelte-check` |
| `npm run build` | 构建前端到 `web/dist` |
| `npm run sample` | 重新生成 `examples/` 下的示例 CSV |
| `npm run clean:data` | 一键清理运行时数据（路线/设置/录制） |
| `npm run clean:data:dry` | 预演清理，不实际删除 |

配置见 [.env.example](.env.example)（复制为 `.env` 即可，Node 24 原生读取，无需 dotenv）。

---

## 界面

<img width="1920" height="913" alt="image" src="https://github.com/user-attachments/assets/92f3d8c0-53a6-4729-a243-ed3deab11c4c" />

┌──────────────────────────────────────────────────────────────────────────────┐
│ ◈ MockGPS  ●已连接   [瓦片源▾] [坐标系▾]        8.3 km/h        [设备▾]      │
├──────────────┬────────────────────────────────────────────┬──────────────────┤
│ 连接状态     │                                            │ ⬆ 拖入 Excel     │
│ 交互模式     │              ● 实时标记                    │ 列映射预览       │
│ 速度控制     │              ── 已走 / ┈┈ 未走             │ 校验结果         │
│ 坐标读数×3   │                                            │ 路线列表         │
│ 回放倍率     │              [地图全幅]                    │ 回放控制         │
└──────────────┴────────────────────────────────────────────┴──────────────────┘
```

### 三种鼠标定位模式

| 模式 | 行为 | 适用 |
| --- | --- | --- |
| **浏览 browse**（默认） | 单击地图任意位置 → 立即瞬移 | 快速跳点，不会误触发 |
| **悬停 hover** | 鼠标移动即定位（写入 130ms 防抖） | 沿路线"摸"位置 |
| **拖拽 drag** | 按住左键连续移动 | 手动"滑行" |

热路径设计保证了流畅度：前端只在**本地**做 rAF 指数平滑（`alpha = 1 - e^(-dt/120ms)`），
后端广播 10Hz，屏幕上是 60fps；位置数据**不进入** Svelte 响应式系统，因此拖动地图不会触发组件重渲染。

### 键盘快捷键

| 键 | 作用 |
| --- | --- |
| `Space` | 回放 播放/暂停 |
| `Esc` | 关闭导入向导 |
| `F` | 切换"跟随" |
| `1` / `2` / `3` | 浏览 / 悬停 / 拖拽 |
| `[` / `]` | 收起 / 展开侧栏 |

### 瓦片源

默认 **Esri 卫星影像（World Imagery）**——免 key、WGS-84、全球可用。**为什么不是 Carto**：实测在某些网络
（含本机所在的中国网络）下，CARTO 对所有 `z/x/y` 都返回同一张 **2513 字节、16 色**的占位图（HTTP 200、
带 CORS 头），地图只显示一块纯色矩形。Carto 选项仍保留，但已标注「⚠ 部分网络返回空白占位图」，
其 `fallbackId` 指向 Esri。

可在顶栏切换，每个源都带可用性徽标（`⚠不稳` / `仅中国` / `需key`）与 tooltip：

| 源 | URL 顺序 | CRS | 中国可用性 | 备注 |
| --- | --- | --- | --- | --- |
| **Esri 卫星**（默认） | `{z}/{y}/{x}` | WGS-84 | ✅ 全球 z12–z19 | 实测色数 4000+ |
| Esri 暗色底图 | `{z}/{y}/{x}` | WGS-84 | ✅ 全球 **z≤16** | z≥17 为无数据瓦片，已钳制 `maxZoom=16` |
| Esri 街道图 | `{z}/{y}/{x}` | WGS-84 | ⚠ 中国 **z≤13** | 中国区 z≥14 无数据，已钳制 `maxZoom=13` |
| Carto 暗色/亮色 | `{z}/{x}/{y}` | WGS-84 | ❌ 本网络全失效 | 占位图，保留作排查 |
| OpenStreetMap | `{z}/{x}/{y}` | WGS-84 | ⚠ 不稳定 | 本机连接超时 |
| 高德地图 / 卫星 | `{z}/{x}/{y}` | **GCJ-02** | ✅ 仅中国境内 | 境外返回空白 |
| 天地图 | `{z}/{x}/{y}` | WGS-84 | ✅ 需 key | 顶栏填入，存 localStorage |

> **Esri 的 URL 是 `{z}/{y}/{x}`（y 在前），与 OSM/Carto/高德 的 `{z}/{x}/{y}` 相反**。写反不会报错，
> 只会静默返回错位图——新增源时务必确认顺序。

### 瓦片失效时会发生什么

这是本项目最容易踩的坑：**失效的瓦片源通常返回 HTTP 200 + 正常 PNG**，Leaflet 不会触发
`tileerror`，`naturalWidth > 0` 也成立，地图只是变成一块纯色矩形——用户无从判断是"地图没加载"
还是"这片区域就这样"。

为此做了三层防护：

1. **启动探测**：对不同地理位置的瓦片做**字节哈希比对**（真实地图不可能两个远隔重洋的瓦片
   完全一致，占位图则必然一致）。零阈值、零猜测；颜色数只作辅助显示，绝不单独判定
   （实测 Esri 稀疏瓦片只有 75 色，任何"色数阈值"都会误伤）。
2. **多档探测**：不只探一个缩放级别。因为 provider 的覆盖率是按级别分层的
   （Esri 街道图在中国 z12 正常、z14+ 全无数据），而本应用默认开在 z15——
   只探 z12 会把"一打开就空白"的源判成健康。
3. **手动换源后体检 + 一键切换**：用户从下拉框选到失效源时，后台探测仍在跑；失败则弹一条
   提示（同一源只提示一次），带「切到 XX」按钮。**不会强制改回**——尊重用户选择权，
   只把事实说清楚。

顶栏的「检测」按钮可随时手动复查当前源，结果就地显示 `✓ 正常（3703 色）` /
`✗ 返回空白占位图`。

- **高德** 坐标系是 **GCJ-02**，前端自动做投影（`wgs84ToGcj02`），真值不变、显示不偏移，
  切换时 `reprojectOverlays()` 会重绘 marker 与轨迹。⚠️ `webrd0x.is.autonavi.com` 是非官方公开端点，
  **仅建议个人本地调试**，商用请走高德开放平台申请 key。

#### 空白瓦片自动检测与回退

占位图是 HTTP 200，**不会触发 `tileerror`**，也不会被 `naturalWidth > 0` 识别。因此：

1. **启动探测**：若初始源非 `verified`（如你手动选了 Carto），用「双瓦片哈希比对」判定——
   取两个相距很远的地理位置（global 用北京/巴黎，cn 用北京/广州），若字节数与哈希完全相同即判为占位图。
   这比「颜色数阈值」可靠：Esri 稀疏瓦片可能只有 75 色，阈值判据必然误判。
2. **运行时回退**：累计 `tileerror`（8s 窗口内 3 次）才切换，避免偶发 5xx 误触发。
3. **幂等**：每次选择最多自动回退一次（`fallbackDoneForSelection`），并用回退链阻断 A→B→A 抖动；
   用户手动换源后会重新获得一次回退机会，且**不会**被启动探测覆盖。
4. 回退时 toast 提供「撤销」，点一下即切回原源。

顶栏「检测」按钮可随时调用 `probeProvider`，返回 `✓ 正常（N 色）` 或 `✗ 返回空白占位图`。


---

## Excel 导入

支持 `.xlsx` / `.csv`（`.xls` 会提示另存）。服务端解析，所以 `curl` 也能导入。

**列名自动识别**（表头归一化后匹配，支持中英文、全角、带单位括号）：

| 字段 | 可识别的列名 |
| --- | --- |
| 纬度 | `lat` `latitude` `lati` `纬度` `lat_deg` `y` |
| 经度 | `lng` `lon` `long` `longitude` `经度` `x` |
| 时间 | `time` `timestamp` `datetime` `date` `时间` `时间戳` `采集时间` |
| 速度 | `speed` `velocity` `spd` `速度` |
| 海拔 | `alt` `altitude` `elevation` `海拔` `高度` |
| 驻留 | `dwell` `stay` `停留` `驻留` |
| 名称 | `name` `label` `名称` `点名` |

- **表头行**：自动扫描前 10 行，取首个同时命中经纬度的行；没有表头则回退 `第1列=纬度、第2列=经度`。
- **坏行不废整份文件**：逐行校验（数字、±90/±180 范围、排除 `(0,0)`），合法行照常入库，坏行返回 `errors[]`（含行号）。
- **时间戳**：支持 ISO、`2024/1/2 3:04:05`、`2024年1月2日`、Excel 序列日期、10/13 位时间戳、纯 `HH:mm:ss`（跨午夜自动进一天）。
- **速度单位**：`> 60` 视为 km/h 自动折成 m/s，否则按 m/s。
- **上限**：10MB / 200,000 点（`MAX_IMPORT_BYTES` / `MAX_IMPORT_ROWS`）。
- 示例：[examples/demo-loop.csv](examples/demo-loop.csv)（带时间戳）、[examples/demo-shanghai-noheader.csv](examples/demo-shanghai-noheader.csv)（无表头）。
  重新生成：`powershell -File scripts/make-sample.ps1`

### 回放语义

- **有时间戳** → 时间轴直接用 Excel 的时间差；`倍率` 整体加速/减速。
- **没有时间戳** → 段时长 = 距离 ÷ 速度。速度优先级：**该点 speed 列 → 默认速度设置**。
- `loop` 模式：`none`（到终点停）/ `loop`（回绕）/ `pingpong`（来回）。
- 支持 `play / pause / resume / stop / seek`，`seek` 用二分定位，O(log n)。
- 加载时按 Douglas-Peucker 抽稀只用于**渲染**，回放精度不受影响。

### 录制回放：为什么会有几千 km/h

录制按 **20 Hz 采样**（每 50 ms 一个点）。如果你快速拖拽鼠标，相邻两点可能相距几百米：

| 50 ms 内移动 | 等效速度 |
| --- | --- |
| 0.1 km | 7,200 km/h |
| 0.5 km | 36,000 km/h |
| 1 km | 72,000 km/h |

这不是 bug，是**数据本身**就这么快。右侧「轨迹录制」卡片因此提供两种回放方式：

| 模式 | 行为 |
| --- | --- |
| **原始节奏** | 严格按录制时的真实时间轴播放（会非常快） |
| **匀速**（默认） | 忽略录制时间戳，按设定的 km/h 匀速推进 |

匀速模式可勾选 **缓动**：起步用 `smoothstep` 加速、临近终点减速，总时长与总距离**精确不变**
（缓动只是把起步/停车的损失摊到中段，中段速度倍率 ≈1.03）。

### 导航模拟（零 key；可选接入百度提升精度）

左侧「导航模拟」卡片：输入起终点地址，或**直接在地图上点选**，然后按设定速度模拟。

#### 两种选点方式

| 方式 | 操作 |
| --- | --- |
| **地址搜索** | 输入关键字 → 下拉建议（自动按到另一端的距离排序，避免同名异地） |
| **地图选点** | 点输入框右侧的 **📍** → 在地图上点一下 → 自动反查路名并填入（`Esc` 取消） |

选点后卡片会显示解析结果，并标注数据来源：

```
路名  建国路99号99-15三层   [百度·门牌级]
北京市朝阳区建外街道建国路99号99-15三层
```

#### 数据来源与精度

| 配置 | 地址搜索 | 地图选点反查路名 |
| --- | --- | --- |
| 无百度 AK（默认） | Nominatim（**路名级**） | Nominatim（路名级） |
| **有百度 AK** | 百度 suggestion（**门牌级**） | 百度 reverse（门牌级） |

实测对比（同一批地址）：

| 查询 | 无 AK（OSM） | 有 AK（百度） |
| --- | --- | --- |
| 世纪大道100号 | ❌ 0 条 | ✅ 上海环球金融中心 |
| 建国路93号 | ❌ 0 条 | ✅ 万达广场东区 |
| 深南大道1003号 | ❌ 0 条 | ✅ 大中华国际金融中心 |
| 天安门 | ✅ | ✅ |

**OSM 在中国的门牌号覆盖率实测为 0/5**，路名级则完全可用（建国路、南京东路、深南大道都准确）。
所以不配 AK 也能用，只是地址必须到路名级别。

#### 接入百度（可选，提升到门牌级）

1. 到 <https://lbsyun.baidu.com/> 注册 → 控制台 → 应用管理 → 创建应用
2. 应用类型选 **「服务端」**，勾选 地理编码 / 逆地理编码 / 地点检索 / 路线规划
3. **IP 白名单填 `0.0.0.0/0`**（本地开发公网 IP 不固定；不填会报 `status: 210`）
4. 把 AK 写进 `.env`：

```ini
BAIDU_AK=你的AK
# 是否让百度也负责路线规划（默认 0：只做地址类，省额度）
BAIDU_ROUTING=0
```

坐标会自动转换：百度用 **BD-09**，本项目内部恒为 **WGS-84**，双向转换已在
`server/src/http/baidu.ts` 与 `web/src/lib/geo/transform.ts` 实现（实测反查国贸得到
「建国路 99 号」、上海外滩得到「中山东二路 1 号」，证明转换无误）。

**百度失败会自动回退 OSM**：AK 失效、配额用尽（`status: 4/220`）、IP 校验失败（`210`）
或网络问题时，自动落到 Nominatim + OSRM，导航不会整体瘫痪。

#### 路线规划

- 驾车 / 步行 / 骑行，**路程是真实道路长度**（实测天安门→国贸：驾车 6.26 km / 步行 5.65 km）。
- 方案名显示真实道路（如「经由 东长安街、西长安街」）。
- 模拟时长 = 路程 ÷ 设定速度，可随时用「回放倍率」再加速。

---

## 接入你自己的项目

Base：`http://127.0.0.1:8787/api/v1`。所有位置接口支持 `?coord=wgs84|gcj02|bd09`（默认 `wgs84`）与 `?device=<id>`。

### 1. 最简单：取一次当前位置

```bash
curl http://127.0.0.1:8787/api/v1/location
```

```json
{
  "deviceId": "default", "deviceName": "默认设备",
  "lat": 39.908823, "lng": 116.39747, "alt": 45, "accuracy": 5,
  "speedMps": 8.3, "heading": 47.2,
  "source": "route", "routeId": "r_7f3a2b1c9d",
  "ts": 1764856120123, "seq": 10234, "coord": "wgs84"
}
```

### 2. 轮询 / SSE（任何语言都能接）

```bash
# 服务端推送，text/event-stream
curl -N http://127.0.0.1:8787/api/v1/stream
```

```js
const es = new EventSource('http://127.0.0.1:8787/api/v1/stream?coord=gcj02');
es.addEventListener('location', (e) => {
  const { lat, lng, speedMps, ts } = JSON.parse(e.data).data;
  console.log(lat, lng);
});
```

```python
import json, requests
with requests.get("http://127.0.0.1:8787/api/v1/stream", stream=True) as r:
    for line in r.iter_lines():
        if line.startswith(b"data:"):
            msg = json.loads(line[5:])
            print(msg["data"]["lat"], msg["data"]["lng"])
```

### 3. WebSocket

```js
const ws = new WebSocket('ws://127.0.0.1:8787/api/v1/ws?coord=gcj02&device=default');
ws.onmessage = (e) => {
  const msg = JSON.parse(e.data);         // {type:'hello'|'location'|'playback'|'devices'|'pong'}
  if (msg.type === 'location') console.log(msg.data.lat, msg.data.lng);
};
// 也可以反写位置（等价于 PUT /location）
ws.send(JSON.stringify({ type: 'location', data: { lat: 39.9, lng: 116.4, coord: 'wgs84' } }));
```

### 4. 伪装成硬件接收机

```bash
curl http://127.0.0.1:8787/api/v1/device/nmea
# $GPGGA,141530.00,3954.5294,N,11623.8482,E,1,08,1.0,45.0,M,0.0,M,,*6A

curl "http://127.0.0.1:8787/api/v1/device/plain"
# 39.908823,116.39747

curl "http://127.0.0.1:8787/api/v1/device/plain?fmt=csv"
# 39.908823,116.39747,45,8.3,47.2,1764856120123
```

（`lat,lng` 顺序；需要 `lng,lat` 时前端/脚本自行交换即可。）

### 5. 完整接口表

| Method | Path | 说明 |
| --- | --- | --- |
| GET | `/health` | 健康检查（含订阅者数、引擎状态） |
| GET | `/state` | 全景快照（设备 / 回放 / 路线 / 设置） |
| PUT | `/settings` | `{defaultCoord, defaultSpeedMps}` |
| GET | `/location` | **当前位置**（一次性读取） |
| PUT | `/location` | 手动置位 `{lat,lng,coord?,alt?,accuracy?,heading?,device?}`，会抢占回放 |
| GET | `/ws` | WebSocket 订阅 |
| GET | `/stream` | SSE 订阅 |
| GET | `/devices` | 设备列表 |
| POST | `/devices` | 新建虚拟设备 `{id?,name?,lat?,lng?,coord?}` |
| DELETE | `/devices/:id` | 删除设备（`default` 不可删） |
| POST | `/routes/preview` | multipart 上传，返回列映射 + 前 20 行预览 |
| POST | `/routes/import` | multipart 上传 Excel/CSV，或 JSON `{points:[...], coord?, name?}` |
| GET | `/routes` | 路线列表 |
| GET | `/routes/:id` | 路线详情（`?offset&limit&coord`） |
| DELETE | `/routes/:id` | 删除路线 |
| POST | `/playback/start` | `{routeId, loop?, multiplier?, startAt?, device?}` |
| POST | `/playback/pause` `/resume` `/stop` | 回放控制 |
| PUT | `/playback/seek` | `{t: 秒}` |
| PUT | `/playback/speed` | `{multiplier: 0.05–200}` |
| PUT | `/playback/loop` | `{loop: none\|loop\|pingpong}` |
| GET | `/device/nmea` | `$GPGGA` 单行文本 |
| GET | `/device/plain` | `lat,lng`（`?fmt=latlng\|csv\|json`） |
| POST | `/coords/convert` | `{from,to,lat,lng}` 或 `{from,to,points:[...]}`，批量上限 10 万点 |
| POST | `/recordings/start` `/stop` | 录制当前轨迹 |
| GET | `/recordings/:device/summary` | 录制摘要（点数/距离/时长/均速/最高速） |
| POST | `/recordings/:device/to-route` | 录制转路线，支持 `uniformSpeed` / `speedKmh` / `rampSeconds` |
| GET | `/recordings/:device/export` | 导出 CSV |
| GET | `/nav/geocode` | 地址解析（`?q=`）→ `[{name,displayName,lat,lng,type}]`；有 AK 时走百度门牌级 |
| GET | `/nav/reverse` | **反查路名**（`?lat&lng&coord`）→ `{street, streetNumber, formatted, district, source}` |
| GET | `/nav/route` | 路径规划（`?fromLat&fromLng&toLat&toLng&profile&alternatives&coord`） |
| POST | `/nav/import-route` | 规划路线转可回放路线（支持 `uniformSpeed`/`speedKmh`/`rampSeconds`） |

错误统一为 `{"error":{"code","message","details?"}}`，HTTP 状态码语义化（400/404/413/422/500）。

### 6. CORS

默认只监听 `127.0.0.1` 时回 `Access-Control-Allow-Origin: *`（无 credentials），任何本地项目都能直接 fetch。
若要像手机一样从局域网访问：

```bash
HOST=0.0.0.0 PORT=8787 npm start
# 然后手机浏览器打开 http://<你的内网IP>:8787
```

此时建议设置白名单：`CORS_ORIGINS=http://192.168.1.20:5180,http://192.168.1.20:8787`。

---

## 多虚拟设备

同一进程里可以有多个"设备"，各自独立位置与回放，用 `?device=<id>` 或 body 里的 `device` 区分：

```bash
curl -X POST http://127.0.0.1:8787/api/v1/devices \
  -H 'content-type: application/json' \
  -d '{"id":"car-1","name":"测试车","lat":31.23,"lng":121.47}'

curl "http://127.0.0.1:8787/api/v1/location?device=car-1"
curl "http://127.0.0.1:8787/api/v1/stream?device=car-1"
```

---

## 坐标系统

内部权威表示恒为 **WGS-84**。写入时用 `coord` 声明来源，读取时用 `?coord=` 指定输出。

- 高德/腾讯 = GCJ-02，百度 = BD-09
- GCJ-02 逆变换用不动点迭代（3 次，误差 < 0.1m）
- 境外坐标不做偏移（`isInChina` 判定）

---

## 项目结构

```
MockGPS/
├─ server/
│  ├─ src/
│  │  ├─ main.ts              启动 + 优雅退出
│  │  ├─ config.ts            环境变量
│  │  ├─ app.ts               Fastify 装配、全部路由、WS/SSE
│  │  ├─ core/
│  │  │  ├─ coords.ts         WGS/GCJ/BD 转换 + haversine
│  │  │  ├─ route.ts          轨迹预处理/插值/采样
│  │  │  ├─ state.ts          Device（单写者）+ Registry
│  │  │  └─ engine.ts         自调度 tick（无漂移、空闲自停）
│  │  ├─ realtime/hub.ts      WS + SSE 广播（背压丢帧）
│  │  ├─ importer/
│  │  │  ├─ mapping.ts        表头别名 / 单元格 / 时间解析
│  │  │  └─ xlsx.ts           Excel + CSV 导入
│  │  └─ persist/store.ts     原子写 JSON
│  └─ test/                   node:test 单元 + API
├─ web/
│  └─ src/
│     ├─ App.svelte           布局 + 生命周期
│     ├─ components/          面板与地图组件
│     ├─ lib/map/             Leaflet 控制器 + 瓦片源
│     ├─ lib/geo/transform.ts 坐标系 + 抽稀
│     ├─ lib/interaction/     鼠标定位状态机
│     ├─ lib/net/             api.ts + ws.ts
│     ├─ lib/state/           ui.svelte.ts（低频）/ live.ts（热路径）
│     └─ styles/tokens.css    设计令牌
├─ data/                      运行时生成（gitignore）
└─ examples/                  示例 CSV
```

## 性能设计要点

1. **无漂移时钟**：`setTimeout` 自调度 + `process.hrtime.bigint()` 算真实 `dt`，不假设 16.67ms。
2. **引擎 20Hz / 广播 10Hz / 前端 rAF 插值**：流量减半，观感 60fps。
3. **每 tick O(1)**：路线预处理成 `Float64Array`（累积时间/距离），tick 只做二分查找，零对象分配。
4. **空闲自停**：无回放、无订阅、无录制 → tick 循环 `unref()` 停表；前端 marker 收敛后 `cancelAnimationFrame`。
5. **背压丢帧**：WS 帧是幂等快照，`bufferedAmount > 256KB` 直接跳过本帧，慢客户端不拖累他人。
6. **热路径绕开框架**：位置更新只写可变对象 + 直调 `marker.setLatLng`，不触发组件 diff。

### 速度汇报的精度处理

对外汇报的 `speedMps` 取轨迹时间轴上 **±0.4s 滑动窗口**内的位移，而不是"整段距离 ÷ 整段时长"。
原因：用户 Excel 的时间戳常常只有秒级精度，整段法会把量化噪声放大成 8~15% 的误差；
滑动窗口能得到稳定的瞬时速度。实测带毫秒时间戳的数据，汇报值与平均速度误差 < 0.1%。

## 验证情况

| 项目 | 结果 |
| --- | --- |
| 后端单元 + API 测试 | **62 项全部通过**（1.1s，`node --test`） |
| 前后端类型检查 | **0 错误 0 警告**（`tsc --noEmit` + `svelte-check`） |
| 生产构建 | **成功**，首屏 JS 40.7 KB gzip + Leaflet 独立 chunk 43.2 KB |
| 真实浏览器 E2E | **23 项断言全部通过**（含瓦片加载、点击定位、Excel 回放、三坐标系读数） |

E2E 覆盖的实际行为：首屏无致命错误卡片、Leaflet 瓦片 56/56 加载成功、WS 订阅建立、
点击地图 → 后端 `seq` 递增且 `source=manual`、CSV 导入 120 点、
回放中位置持续移动且 `speedMps > 0`、三坐标系读数同时正确显示。

## 已知取舍

- **回放进行中禁止鼠标定位**：这是刻意设计（单写者模型），UI 会提示"回放进行中，鼠标定位已临时禁用"。
  如需接管，先暂停回放或点地图时自动抢占（`PUT /location` 会自动暂停回放）。
- **`live.location` 恒为 WGS-84 真值**：WS 订阅固定用 `coord=wgs84`，坐标转换只发生在渲染层，
  避免"显示坐标系"污染真值。第三方接入时按需传 `?coord=`。
- **高德瓦片为非官方端点**：仅建议个人本地调试，商用请申请官方 key 或改用天地图/Esri。
- **Esri 街道/暗灰底图有 zoom 断档**：实测中国区街道图 z≥14、全球暗灰底图 z≥17 返回「无数据瓦片」，
  已按实测把 `maxZoom` 压到 13/16，而非等用户看到灰块才发现。
- **瓦片代理默认关闭**：`TILE_PROXY=1` 才启用。它会把请求集中到本机出口、放大上游压力，
  OSM/高德等 ToS 不允许代理分发；仅在本地自用调试时开启。
- **空白探测的局限**：双瓦片哈希比对能抓住「所有坐标返回同一张图」的占位图，但抓不住
  「所有坐标都返回同一张**真实**空白底图」这种极端情况（例如某源在每个 z 都返回纯色海洋图）。
  像素级颜色统计仅在浏览器可用（Node 无 `OffscreenCanvas`），且只作辅助信号。

## 常见问题

**端口被占用** → `PORT=8788 npm start`（前端 dev 时同步改 `API_TARGET`）。

**地图空白 / 瓦片加载慢** → 先用顶栏「检测」确认该源是否返回占位图；国内建议 Esri 卫星（默认）或高德（本地自用）或天地图（自备 key）。
注意 Esri 街道图在中国 z≥14 无数据、暗色底图 z≥17 无数据 —— 这两者已按实测钳制 `maxZoom`。

**自动切换了瓦片源** → 这是空白探测生效（占位图/持续失败）。toast 可点「撤销」切回，或在顶栏自行改选。

**需要跨域读瓦片像素** → 设 `TILE_PROXY=1` 启动后端，走同源 `/api/v1/tiles/:provider/:z/:x/:y.png`（200 条 / 5 分钟 LRU 缓存）。

**坐标有 300–500m 偏移** → 你用的瓦片是 GCJ-02（高德/腾讯）却直接传了 WGS-84。用 `?coord=gcj02` 或让前端自动投影。

**`.xls` 打不开** → 旧格式不支持，另存为 `.xlsx` 或 `.csv`。

**导入后回放速度很怪** → 检查是否带时间戳。带时间戳的路线以时间戳为准，`倍率` 才是调速旋钮；没有时间戳的才用"基础移动速度"。

---

## 许可与合规

本项目仅用于本地开发与测试。使用**高德瓦片**时请注意其服务条款（非官方端点为个人调试用途）；商用请申请官方 key，
或改用 OpenStreetMap / 天地图 / Carto。
