# omni-fetch One-Click Clipper (MV3)

仅使用 `activeTab`、`storage` 与 `scripting` 权限：只在用户主动点击扩展图标时读取当前活动标签页的可见 DOM/Meta 信息（不读取 Cookie、LocalStorage 或后台嗅探流量），通过 `http://127.0.0.1:<port>/api/clip` 投递至 F08 本地工作台。

## Chrome 158 开发者模式安装

> Chrome 158 正式版默认忽略 `--load-extension`，请通过界面一次性加载：

1. 打开 `chrome://extensions/`，开启右上角 **开发者模式**；
2. 点击 **加载已解压的扩展程序**，选择本目录 `extensions/omni-clipper-mv3/`；
3. 记录扩展卡片显示的 ID（或点击扩展图标在弹窗顶部查看 `chrome-extension://<id>`）；
4. 启动工作台前设置允许的扩展 Origin：
   ```powershell
   $env:OMNI_CLIP_ALLOWED_ORIGINS = "chrome-extension://<你的扩展ID>"
   npm.cmd run cli -- workbench
   ```
5. 将控制台输出的 `url`（含 `#token=...`）粘贴到扩展弹窗并点击 **保存配置**，即可在任意页面一键剪藏。

## 零安装回退方案（无需扩展）

未加载扩展时，可直接使用以下任一零安装入口直投 F08 工作台：
- **CLI**：`npm.cmd run cli -- clip --file <clip.json>`（支持 `--file -` 从标准输入读取）
- **MCP**：调用 `workbench_clip` 工具传入 `ClipPayloadV1` JSON
