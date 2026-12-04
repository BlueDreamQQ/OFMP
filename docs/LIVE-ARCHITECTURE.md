# 联机层：协议与降级约定

工作区、在线状态、「加入」都按**有服务器就能用**实现。这份文档是客户端与服务器之间的契约：
服务器就绪后照着它自检，界面不需要再改。

## 1. 三个身份，别混淆

| 身份 | 来源 | 用途 |
|---|---|---|
| **Gitee 访问令牌** | 平台生成，存本机加密 | 读写团队仓 / 私有仓（地图本身） |
| **联机编辑者 ID**（actor） | 客户端首次启动生成，存 `localStorage` | 在线状态里去重自己的心跳 |
| **显示名** | 项目设置里的名字 | 在线状态里给人看 |

在线状态**不需要登录**：它只回答"谁把这张图打开了"，不决定"谁能改"。读写权限仍然由仓库决定。

## 2. 工作区 = 仓库

```
workspace = "owner/repo"       例如 BlueDreamQQ/ofmp-map
map       = 仓库内路径          例如 shared-maps/harbour.ofmp
```

## 3. 接口

所有请求都是无凭据的 JSON，路径在协作服务上（默认 `http://127.0.0.1:8787`）。

### 心跳（进入/保持在编辑状态）

```http
POST /api/presence
{ "workspace": "BlueDreamQQ/ofmp-map",
  "map": "shared-maps/harbour.ofmp",
  "actor": "actor-7f3a…",
  "name": "蓝梦" }

200 { "peers": [ { "actor": "actor-…", "name": "蓝梦", "since": 1795954511317 } ] }
```

返回**同一张图**上所有在线编辑者。客户端每 **20 秒**发一次；`since` 是首次进入的时间，重复心跳不会改变它。

### 离开

```http
DELETE /api/presence
{ "workspace": "...", "map": "...", "actor": "..." }
```

关闭地图、切换地图、退出应用时调用。不调用也有兜底：记录 **60 秒**没有心跳就自动过期。

### 查询

```http
GET /api/presence?workspace=owner/repo&map=shared-maps/a.ofmp
GET /api/presence/overview?workspace=owner/repo
```

`overview` 给首页用，返回"哪张图有几个人在编辑"：

```json
{ "workspace": "BlueDreamQQ/ofmp-map",
  "maps": { "shared-maps/a.ofmp": [ { "actor": "…", "name": "蓝梦", "since": 0 } ] } }
```

### 出错

| 情况 | 返回 |
|---|---|
| 工作区格式不对 / 路径含 `..` / actor 太短 | `400 { error }` |
| 方法不对 | `405` |
| 请求过多 | `429`（全局限流 180 次/分钟） |

## 4. 客户端的降级约定

`createLiveProvider()` 的每个方法都**不会抛异常**，只返回结果：

```js
{ connected: true,  peers: [...] }   // 服务器在线
{ connected: false, peers: [], reason: '连接超时' }  // 没配置 / 连不上 / 超时 / 5xx
```

所以界面只需要判断 `connected`：

| 状态 | 首页 | 编辑器 |
|---|---|---|
| 未配置服务器 | 「加入」置灰，标注"需要协作服务" | 不上报在线状态 |
| 配置了但连不上 | 同上，额外显示"服务未响应" | 静默忽略，不打扰编辑 |
| 正常 | 显示头像与人数，可加入 | 每 20 秒心跳，关闭时离开 |

超时 6 秒；请求失败不影响任何本地操作。

## 5. 「加入」将来做什么

现在保留可见、置灰。服务器就绪后，点击「加入」将走已有的实时协作房间协议：

```
POST /api/collaboration/rooms/{房间}/join
GET  /api/collaboration/rooms/{房间}/events        (SSE 推送)
POST /api/collaboration/rooms/{房间}/transactions  (编辑事务，服务端做乐观并发)
```

工作区的每张地图会映射到一个固定房间（以 `workspace` + `map` 派生），这样"同一张图的人"天然聚在同一个房间。

## 6. 部署自检清单

```bash
# 1) 服务起来
curl http://127.0.0.1:8787/api/health
# {"status":"ok","protocol":1}

# 2) 在线状态可用
curl -X POST http://127.0.0.1:8787/api/presence \
  -H 'Content-Type: application/json' \
  -d '{"workspace":"BlueDreamQQ/ofmp-map","map":"shared-maps/sample-city.ofmp","actor":"actor-selftest01","name":"自检"}'

# 3) 总览可用
curl 'http://127.0.0.1:8787/api/presence/overview?workspace=BlueDreamQQ%2Fofmp-map'

# 4) 管理端（如需审核账号）
open http://127.0.0.1:8787/admin/
```

客户端侧：项目设置里填协作服务地址后，「加入」按钮会自动点亮，首页开始显示在线人数。
