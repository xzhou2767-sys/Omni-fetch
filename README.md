# Omni-fetch

本地优先、跨平台的媒体信息检索、视频分层理解、本地工作台预览与高质量持久下载工具（MCP Server + 薄 CLI + 本地轻量工作台 + MV3 剪藏扩展）。

> **定位与边界**：面向单用户本机使用的有界工具。支持按任务使用零浏览器公开路径、隔离研究浏览器或用户显式授权的本机托管会话；**仅获取与下载正常可见内容，不绕过 DRM、付费墙、会员限制或验证码/登录墙**；所有浏览器配置、登录态与下载文件均严格留存本机 `OMNI_DATA_DIR`。

---

## 核心能力

- **8 平台统一接入（v2 显式契约）**：Bilibili、X (Twitter)、小红书、YouTube、抖音、Reddit、Instagram、知乎（按平台能力支持 `search` / `list` / `detail` / `comments` / `resolve_media` 与通用 `access`）。
- **低风控分层传输**：
  - B 站 / X / YouTube / Reddit 支持零浏览器公开路径优先；
  - 小红书 / 抖音 / Instagram / 知乎及 YouTube 字幕默认通过隔离研究 Chrome（`OMNI_BROWSER_TRANSPORT=auto`）被动截获，绝不触碰日常 Chrome `User Data`；
  - 需要登录态时由用户在独立托管会话中显式完成登录（`account_login` / `login`）。
- **视频分层低成本理解（Agent-Friendly）**：
  - 优先提取平台现有字幕（`video_subtitles`）；
  - 可选按需本地 `whisper.cpp` GPU/CPU 语音转写（`video_asr`，默认关闭，不自动下载权重）；
  - 全片 6–9 格分镜概览（`video_overview`）+ 指定秒数高清原帧提取（`video_frames`）。
- **本地轻量可视工作台与一键剪藏**：
  - 零构建纯静态本地回环工作台（`workbench_panel` / `workbench`），支持批次浏览、图文灯箱、视频预览与分镜联动、R8 跨平台去重与推广识别（`messages_analyze`）；
  - 配套仅请求 `activeTab` 的 MV3 浏览器扩展（`extensions/omni-clipper-mv3`），将日常浏览页面显式推入本地工作台（`workbench_clip`）。
- **显式单条高质量持久下载**：
  - 支持视频（含 B 站 DASH 与受控 HLS 离线音视频合并及 `ffprobe` 核验）、单图 / 多图套图（含 `manifest.json`）、实况图、视频封面与指定评论配图；
  - 统一落盘至 `<OMNI_DATA_DIR>/downloads/`，原子发布、绝不覆盖既有文件，且与临时预览缓存严格隔离。
- **本机运维与诊断**：
  - `ops_diagnostics` 核验数据目录与槽位锁状态；`ops_cleanup` 支持 `dryRun` 预览并保护登录态与已下载归档。

---

## 运行前提

- **Node.js** `>= 22`
- **Google Chrome**（用于受管/隔离研究浏览器模式；可通过 `OMNI_PLAYWRIGHT_CHANNEL=chrome` 复用系统 Chrome）
- **FFmpeg / FFprobe**（用于视频分镜预览、DASH/HLS 离线合并与成品核验）
- **可选工具**：
  - `yt-dlp`（用于 YouTube 等匿名视频下载回退，可通过 `OMNI_YTDLP_PATH` 指定）
  - `whisper.cpp`（`whisper-cli` + 本地 ggml 模型，仅在需要本地离线 ASR 语音转写时通过 `asr-configure` 显式登记）

---

## 快速开始

### 1. 安装与构建

```bash
git clone https://github.com/xzhou2767-sys/Omni-fetch.git
cd Omni-fetch
npm ci --ignore-scripts
npm run build
```

> 如需使用 Playwright 自带 Chromium 而非系统 Chrome，可执行 `npm run install:browser`。

### 2. 作为 MCP Server 接入 AI 客户端

构建完成后，在支持 Stdio MCP 的客户端配置中加入（共暴露 **35 个 MCP 工具**）：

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

### 3. 通过 CLI 直接使用

```bash
# 查看能力与本机外部工具状态
node dist/cli/index.js capabilities
node dist/cli/index.js download-capabilities

# 匿名下载示例
node dist/cli/index.js download --platform bilibili --id BV1GJ411x7h7 --target video

# 按需为受管平台手动登录一次（凭据仅存本机 OMNI_DATA_DIR）
node dist/cli/index.js login --platform bilibili

# 启动本地轻量工作台
node dist/cli/index.js workbench

# 可选：登记本机已有的 whisper-cli 与多语模型（默认关闭，不自动下载）
node dist/cli/index.js asr-configure --executable /path/to/whisper-cli --model /path/to/ggml-small-q5_1.bin --gpu auto
```

### 4. 加载 MV3 剪藏扩展（可选）

1. 在 Chrome 打开 `chrome://extensions/` 并启用「开发者模式」；
2. 点击「加载已解压的扩展程序」，选择本仓库下的 `extensions/omni-clipper-mv3`；
3. 启动 `workbench` 后，在任意网页点击扩展图标即可将当前页送入本地工作台。

---

## 常用环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `OMNI_DATA_DIR` | `./data` | 浏览器配置、登录态、缓存、日志与 `downloads/` 根目录 |
| `OMNI_BROWSER_TRANSPORT` | `auto` | `auto` 优先走隔离研究 Chrome；设为 `playwright` 可切回 Playwright 路径 |
| `OMNI_PLAYWRIGHT_CHANNEL` | 未设置 | 设为 `chrome` 以复用系统 Chrome |
| `OMNI_YTDLP_PATH` | 自动探测 | 指定本机 `yt-dlp` 可执行文件路径 |
| `NODE_USE_ENV_PROXY` | 未设置 | Node 22/24 设为 `1` 以使内置 `fetch` 继承 `HTTP_PROXY` / `HTTPS_PROXY` |
| `OMNI_HEADLESS` | `1` | 设为 `0` 以有头模式排障 |

---

## 问题反馈

欢迎通过 [GitHub Issues](https://github.com/xzhou2767-sys/Omni-fetch/issues) 提交 Bug 报告或功能建议。提交日志前请务必确认已移除任何 Cookie、Token 或个人目录路径。
