# 两个人的相册

GitHub Pages 提供页面，Cloudflare Worker 校验访问密钥，D1 保存顺序、说明和日期，Workers KV 保存图片。拿到完整链接的人可以查看、增加、编辑和删除照片。

## 开通共享

首次搭建新相册时，在本目录运行以下命令。已有相册可直接使用 `wrangler.jsonc` 中的资源绑定。

Workers KV 免费计划包含 1 GB 存储空间和每天 1,000 次写入。新照片在其他地区可能要超过一分钟才显示。

```sh
npx wrangler login
npx wrangler d1 create christmas-album
npx wrangler kv namespace create christmas-album-photos
cp wrangler.jsonc wrangler.local.jsonc
```

从 `wrangler.jsonc` 复制一份 `wrangler.local.jsonc`。将数据库 UUID 填入本地文件的 `DB.database_id`，将 KV 命名空间 ID 填入 `PHOTOS.id`，并把密钥摘要填入 `ALBUM_TOKEN_SHA256`。本地文件已排除在 Git 之外。

```sh
node -e 'const c = require("node:crypto"); const key = c.randomBytes(32).toString("base64url"); console.log("链接密钥", key); console.log("ALBUM_TOKEN_SHA256", c.createHash("sha256").update(key).digest("hex"))'
```

配置文件的 `ALBUM_TOKEN_SHA256` 只填第二行的 64 位十六进制摘要。第一行的密钥只用于私人分享链接的 `#` 片段和浏览器本地存储，切勿写进代码、配置文件或提交记录。

```sh
npx wrangler --config wrangler.local.jsonc d1 migrations apply christmas-album --remote
npx wrangler --config wrangler.local.jsonc deploy
```

将输出的完整 HTTPS 域名（例如 `https://christmas-shared-album.<子域名>.workers.dev`）填到 `public/Christmas/memories.html` 的 `ALBUM_API_BASE`，去掉末尾斜杠。更新 GitHub Pages 后，使用带密钥的相册链接分享给对方。更换密钥时，更新摘要并重新部署 Worker，旧链接随即失效。

## 页面接入

所有请求发往 Worker 根路径下的 `/api/`，携带 `Authorization: Bearer <链接密钥>`。图片也需要鉴权，页面用 `fetch` 读取图片后显示。生产页面来源为 `https://weitao-xiong.github.io`，本地预览支持 `localhost:4321` 和 `127.0.0.1:4321`。

- `GET /api/photos` 按顺序返回 `{photos: [{id, caption, date, wide, position, createdAt}]}`。`wide` 为 1 时照片占满整行，新上传的照片默认为 0。
- `GET /api/photos/:id/image` 返回图片。
- `POST /api/photos` 接收表单 `file`、`caption` 和 `date`。每张照片最大 20 MiB，支持 JPEG、PNG、WebP、GIF 和 AVIF。每次新上传可生成一个 `requestId`（UUID），重试时沿用相同值，避免重复添加。返回 `{photo}`。
- `PATCH /api/photos/:id` 接收 JSON，可单独或一起更新 `caption`、`date` 和 `wide`，返回 `{photo}`。说明最多 500 个字符，日期为 `YYYY-MM-DD`，均可用空字符串清除。发送 `{"wide": true}` 让照片占满整行，发送 `{"wide": false}` 恢复普通宽度。
- `PATCH /api/photos/order` 接收 JSON `{ids: [...]}`，需按新顺序包含所有照片各一次。返回 `{photos}`。遇到 409 时先重新加载列表。
- `DELETE /api/photos/:id` 删除照片，返回 `{ok: true}`。失败时可用相同 ID 重试。

错误响应均为 `{error: "原因"}`。
