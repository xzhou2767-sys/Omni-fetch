# Omni-fetch

> [!IMPORTANT]
> **写在前面（项目定位与声明）**
>
> 当前项目仅供 **vibe coding** 意义上的工作流学习和参考（配套的 **SSD 规范驱动开发工作流**将在本仓库更晚些时候整理发布）。
>
> 本人没有编程基础，全部代码均在学习与探索 AI 协作开发的过程中完成，目前项目仍存在很多漏洞、边界缺陷与粗糙之处，**不建议当作稳定生产工具依赖**。本仓库的核心目的，是分享 **「多平台信息整合」** 这一产品与架构思路，供同样在做 AI 工作流或个人效率工具的朋友参考、拆解与交流。

---

## 一、核心思路：为什么做「多平台信息整合」？

日常做话题调研、资料收集或复盘时，信息往往分散在 B 站、X、小红书、YouTube、抖音、Reddit、Instagram、知乎等多个平台，而 AI 助手通常无法直接、安全、可控地看到这些实时内容。本项目尝试用一套**本地优先、单用户有界**的思路把它们串起来：

```text
  多平台信息源（8 平台）
        │
        ├─ 1. 分层获取：公开零浏览器 HTTP 优先 → 隔离研究 Chrome 被动截获 → 显式人工托管登录
        ▼
  统一结构化契约（MCP 35 工具 + 薄 CLI）
        │
        ├─ 2. 降本理解（视频分层）：先读平台原字幕 → 按需本地 ASR → 6~9 格分镜概览 → 按秒精准抽帧
        ├─ 3. 信息聚合与去重：跨平台批次汇总、去重与推广信号筛查
        ▼
  人机协同消费与归档
        ├─ 本地轻量工作台（零构建回环 Web 面板，图文/视频/评论统一回看）
        ├─ 日常浏览器一键剪藏（仅 activeTab 的 MV3 扩展，不碰日常 Chrome Profile）
        └─ 显式单条高质量持久下载（视频/套图/实况/封面/评论配图，独立落盘不覆盖）
```

哪怕代码本身并不完美，希望这四个设计取舍能给你带来启发：

1. **尽量不靠重型自动化硬撞平台**：能走公开 HTTP 就绝不开浏览器；不得不走浏览器时优先用独立隔离的普通 Chrome 被动截获，避免与日常浏览器混用。
2. **让 AI“省着看”视频**：不把整条视频硬塞给模型，而是按「原字幕 → 可选本地语音转写 → 缩略分镜图 → 关键秒数高清帧」由粗到细逐层按需读取。
3. **工具既给 AI 用，也给人用**：同一套底座同时提供 **MCP Server**（Agent 对话调用）、**薄 CLI**（脚本编排）和 **本地可视工作台 + MV3 剪藏扩展**（人主动浏览与收集）。
4. **本地数据与合规边界优先**：所有浏览器配置、登录态和下载文件只留在本机 `OMNI_DATA_DIR`，只处理正常可见内容，不绕过付费墙、DRM 或人机验证。

---

## 二、当前已探索的功能模块（实验性参考）

| 模块 | 思路与实现概览 |
| --- | --- |
| **多平台适配层** | 覆盖 Bilibili、X、小红书、YouTube、抖音、Reddit、Instagram、知乎（按各平台实际边界支持 `search` / `list` / `detail` / `comments` / `resolve_media` 与通用 `access`） |
| **视频分层理解** | `video_subtitles`（原字幕）→ `video_asr`（可选本机 `whisper.cpp` 转写，默认关闭且不自动下载模型）→ `video_overview`（分镜图）→ `video_frames`（原帧） |
| **本地工作台与剪藏** | `workbench_panel` 启动本机回环工作台；搭配 `extensions/omni-clipper-mv3` 实现日常网页一键送入本地索引；`messages_analyze` 提供跨平台去重与推广识别 |
| **单条高质量下载** | `media_download` 支持可见最高画质视频（含 DASH / HLS 离线合并与 `ffprobe` 校验）、单图/套图、实况图、视频封面与指定评论配图 |
| **本机运维与诊断** | `ops_diagnostics` 检查数据目录与锁状态；`ops_cleanup` 支持 `dryRun` 预览清理过期缓存而不伤登录态与已下载文件 |

---

## 三、如何试跑与拆解参考

### 方式 1：下载 Windows 离线体验包（开箱试用）

前往 **[GitHub Releases（v0.1.0）](https://github.com/xzhou2767-sys/Omni-fetch/releases/tag/v0.1.0)** 下载 `Omni-fetch-win-x64-core-v0.1.0-20261219.zip`（约 34 MB，已打包生产依赖与 `yt-dlp.exe`，零个人数据），解压后阅读包内 `START-HERE.md` 并运行 `setup-windows.cmd` / `start-workbench.cmd`。

> 本机需预先安装 **Node.js ≥ 22**、**Google Chrome** 与 **FFmpeg / FFprobe**。

### 方式 2：从源码构建

```bash
git clone https://github.com/xzhou2767-sys/Omni-fetch.git
cd Omni-fetch
npm ci --ignore-scripts
npm run build
```

**CLI 快速查看能力与启动工作台：**

```bash
node dist/cli/index.js capabilities
node dist/cli/index.js download-capabilities
node dist/cli/index.js workbench
```

**作为 MCP Server 接入支持 Stdio 的 AI 客户端：**

```json
{
  "mcpServers": {
    "omni-fetch": {
      "command": "node",
      "args": ["/path/to/Omni-fetch/dist/mcp/server.js"],
      "env": {
        "OMNI_DATA_DIR": "/path/to/Omni-fetch/data",
        "OMNI_PLAYWRIGHT_CHANNEL": "chrome",
        "OMNI_BROWSER_TRANSPORT": "auto",
        "NODE_USE_ENV_PROXY": "1"
      }
    }
  }
}
```

**加载 MV3 剪藏扩展（可选）：** Chrome 打开 `chrome://extensions/` → 开启开发者模式 →「加载已解压的扩展程序」→ 选择 `extensions/omni-clipper-mv3`。

---

## 四、已知局限与使用提醒

- **实验性质与漏洞提醒**：作者非科班/无编程基础，项目由 vibe coding 迭代完成，代码结构、错误处理与跨环境兼容性（尤其非 Windows 环境）必然存在诸多未覆盖的漏洞，请勿直接用于关键业务或线上部署。
- **平台时效性**：社交与视频平台的接口、页面结构及风控策略随时可能变化，部分适配器可能出现失效、返回空结果或触发登录墙/验证码，程序会如实报错停止，不做绕过。
- **隐私与账号安全**：如体验登录态功能，请仅在本机独立 `OMNI_DATA_DIR` 下使用，切勿将你的 `data/` 目录分享给他人或上传到公开仓库。

---

## 五、后续预告与交流

- **SSD 工作流发布预告**：本项目从零构思、拆解到多轮验证，完整依托了一套面向 AI 协作的 **SSD（规范驱动开发）vibe coding 工作流**。整理脱敏后，将在本仓库后续陆续公开这份工作流实践方法，供想了解“非程序员如何借助规范把复杂 vibe coding 项目推进落地”的朋友参考。
- **欢迎交流与指正**：如果你发现漏洞、有更好的「多平台信息整合」设计想法，或想一起探讨 vibe coding 工作流，欢迎随时在 **[Issues](https://github.com/xzhou2767-sys/Omni-fetch/issues)** 留言！
