# 这个仓库与上游的关系

本仓库基于 [ofoa/OFMP](https://github.com/ofoa/OFMP)（Open Fictional Map Pointer，架空地图编辑器）。
上游的原始代码在这里**不是**以 git 历史的方式继承的：本仓库的第一笔提交是一次性导入，之后所有工作都在此基础上提交。
因此两边**没有共同祖先**，无法直接 rebase / merge，只能按文件对比。

## 上游当前版本

| 分支/标签 | 说明 |
|---|---|
| `upstream/main` | 上游主线，含 macOS 支持、Android WebView 兼容修复、大图渲染优化 |
| `upstream/codex/windowschromium` | 上游的 Windows/Chromium 实验分支 |
| `v1.0.0` / `v1.0.1` | 上游发行标签 |

同步上游的办法：

```bash
git fetch upstream --tags
git diff upstream/main --stat          # 看差异
git checkout upstream/main -- <文件>   # 单向取某个文件
```

## 本仓库加了什么

相对上游，主要多出**协作与共享**这一层（其余是同一份编辑器代码）：

| 能力 | 位置 | 说明 |
|---|---|---|
| 实时协作房间 | `server/collaboration-server.mjs`、`src/editor/collaboration/` | 创建/加入房间，改动以事务推送，服务端做乐观并发 |
| 云端地图（账号） | `server/member-library.mjs`、`src/editor/cloud/cloud-file-library.js` | 邀请码注册、个人私有/团队共享、版本防覆盖 |
| 仓库地图（无服务器） | `electron/repo-library.cjs`、`src/editor/cloud/repo-library.js` | 直接读写 Gitee 公开仓/私有仓，支持软件内上传 |
| 桌面端桥接 | `electron/cloud-api.cjs` | 让 `file://` 页面能安全访问协作服务（令牌留在主进程） |
| 便携打包 | `scripts/build/package-prebuilt.mjs` | 免 emsdk 打包，产物与发行版一致 |
| Docker 部署 | `Dockerfile`、`compose.yaml` | 协作 API + 网页编辑器同镜像 |

## 已知差距

- 上游的 **macOS 支持**（`0c4bd54 feat(macos)`）未合入本仓库。
- 上游的 **Android WebView 启动修复** 与 **大图性能优化** 未合入。
- wasm 几何内核在 Web Worker 中实例化失败（CSP），回退到 JS 路径；上游同样存在。

## 构建

```powershell
npm install
npm run package:win:prebuilt     # 免 emsdk 的便携包
```

## 许可

上游与本仓库均为 MIT。第三方库、地图样式与数据遵循各自许可，见 `LICENSE` 与各目录说明。
