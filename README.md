# 社交卡片生成器（Social Visual Card Generator）

把 X 长文、帖子、播客稿一键做成 1080 宽高清图片卡组。Cloudflare Workers 单文件前端 + 一个抓取接口，零密钥、零数据库、零构建。

## 功能

- **三种输入**
  - 粘贴 X / Twitter 帖子链接：服务端抓取全文（长文 Article 全文、作者、头像、配图），头像与配图内嵌为 dataURL，避免画布跨域污染；
  - 直接输入文字（支持轻量标记：`##` 小标题、`-` 列表、`>` 引用、`**加粗**`、空行分段）；
  - 播客 / 访谈逐字稿：自动去掉时间戳并分段。
- **5 套模板**：暗黑极客（黑底荧光绿等宽感）、苹果备忘录（米白纸圆角）、高对比大字报（黑底白字大字号）、网格纸笔记（网格线背景）、清新渐变（浅色渐变圆角卡）。每套含作者行（头像 / 昵称 / @handle / 认证标）、正文排版、页脚页码。
- **自动分页**：长内容按版面自动切分，标题不孤行、段落避孤行，配图整块排版。
- **自定义**：背景渐变（预设色板 + 双色自选，深浅自动适配文字色）、正文字号滑杆、比例 3:4 / 4:5 / 1:1、作者行显隐、页脚文字。
- **导出**：Canvas 渲染 1080 宽 PNG，预览画布即导出画布（像素一致）；单张下载 + 全部打包 ZIP（自写 store 模式打包器，无第三方依赖）。
- **历史**：最近卡组保存在浏览器 localStorage，可一键重新打开（无账号、无服务器存储）。

## 架构

```
social-card-cf/
├── wrangler.toml        # Workers 配置（assets 指向 public，/api/* 先走 Worker）
├── package.json
├── src/index.js         # Worker：静态资源 + /api/fetch
├── public/index.html    # 完整前端（单文件，中文界面，移动端优先）
└── test/                # 本地测试（node 等效服务 + 无头浏览器渲染验证）
```

- `GET /api/fetch?url=<x.com 帖子链接>`（也支持 `POST {"url": ...}`）：调用公开接口 `https://api.fxtwitter.com/{user}/status/{id}`，把推文 / Article 规范化为内容块（标题、段落、小标题、列表、引用、代码、配图），并把头像与配图转成 dataURL 返回。
- 防滥用：只允许 `x.com` / `twitter.com` 的 status 链接（严格正则校验）、同 IP 每分钟限速 10 次、上游响应 3MB 上限、图片仅限 `*.twimg.com` 且单张 ≤1.2MB、超时控制。
- 排版与渲染全部在浏览器 Canvas 完成，服务器不存储任何用户内容。

## 本地开发

```bash
npm install
npm run dev          # wrangler dev，打开 http://127.0.0.1:8787
```

无 wrangler 时也可以跑等效本地服务测试（用 node 直接加载 Worker 代码）：

```bash
npm run test:api     # 接口测试：抓取真实链接、校验、限速
npm run test:render  # 无头 Chromium 渲染测试：分页、五套模板、PNG/ZIP 导出
```

> 注意：`wrangler dev` 的本地运行时出网不走系统代理；在需要代理的网络环境里，`/api/fetch` 的上游请求可能失败，此时用上面的 node 测试验证接口逻辑（同一份 Worker 代码）。

## 部署（Cloudflare Workers Builds）

1. 把本目录推到 GitHub 仓库（建议仓库名 `social-card-cf`）。
2. Cloudflare 控制台 → Workers & Pages → Create → Workers → Import a repository，选择该仓库。
3. 构建设置：
   - Build command：留空（或 `npm install`）
   - Deploy command：`npx wrangler deploy`
4. 部署完成后访问分配的 `*.workers.dev` 地址；需要自定义域名时在 Worker 的 Settings → Domains & Routes 绑定。

无需配置任何环境变量或密钥。`wrangler.toml` 中的 Worker 名为 `social-card-generator`。

## 说明

- 抓取依赖第三方公开接口 fxtwitter 的可用性；接口不可用时页面会给出中文错误提示，可改用「直接输入」。
- 历史记录仅存于用户自己的浏览器，清除浏览器数据即删除。
- 卡片中的图片来自原帖公开配图；转发使用时请尊重原作者版权。
