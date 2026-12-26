# 两个人的相册

GitHub Pages 的 `/photo/`、`/places/`、`/coffee/`、`/records/` 分别提供相册、足迹、咖啡店护照和唱片架。访客可以浏览预览图、说明、公开足迹、咖啡手记和歌曲。想去的地方及全部地点便签仅编辑者可见。Cloudflare Worker 校验编辑密码和临时会话，D1 保存顺序、说明和日期，Workers KV 保存原图。旧的邀请链接按访客权限打开。

## 开通共享

首次搭建新相册时，在本目录运行以下命令。已有相册可直接使用 `wrangler.jsonc` 中的资源绑定。

Workers KV 免费计划包含 1 GB 存储空间和每天 1,000 次写入。新照片在其他地区可能要超过一分钟才显示。

```sh
npx wrangler login
npx wrangler d1 create christmas-album
npx wrangler kv namespace create christmas-album-photos
cp wrangler.jsonc wrangler.local.jsonc
```

将数据库 UUID 填入本地文件的 `DB.database_id`，将 KV 命名空间 ID 填入 `PHOTOS.id`。本地文件已排除在 Git 之外。首次部署时，用受保护的临时 JSON 文件提供两个 Worker Secret，用字符串保存六位编辑密码 `ALBUM_EDIT_PASSWORD`，用独立生成的 32 字节随机值的十六进制表示作为 `ALBUM_SESSION_KEY`。后续部署可省略 `--secrets-file`。轮换任一项都会使已有编辑会话失效。

```sh
npx wrangler --config wrangler.local.jsonc d1 migrations apply christmas-album --remote
npx wrangler --config wrangler.local.jsonc deploy --secrets-file /path/to/private/secrets.json
```

将输出的完整 HTTPS 域名填到 `public/journal/session.js` 的 `ALBUM_API_BASE`，去掉末尾斜杠。使用备用 Pages 网关时，将 `ALBUM_GATEWAY` 指向绑定同一个 Worker 的网关。

## 页面接入

生产页面来源为 `https://weitao-xiong.github.io`，本地预览支持 `localhost:4321` 和 `127.0.0.1:4321`。照片列表、地点列表和预览图公开可读。原图和所有修改请求都需携带 `Authorization: Bearer <编辑会话>`。

- `POST /api/session` 接收 JSON 字段 `password`，返回有效期 8 小时的签名会话。登录请求受 `EDITOR_LOGINS` 限流。`GET /api/session` 校验会话。
- `GET /api/photos` 按顺序返回 `{photos: [{id, caption, date, wide, position, createdAt}]}`。`wide` 为 1 时照片占满整行，新上传的照片默认为 0。
- `GET /api/photos/:id/preview` 通过 Images 转码，返回长边不超过 960 像素的预览图。
- `GET /api/photos/:id/image` 在会话校验通过后返回原图。
- `POST /api/photos` 接收表单 `file`、`caption` 和 `date`。每张照片最大 20 MiB，支持 JPEG、PNG、WebP、GIF 和 AVIF。每次新上传可生成一个 `requestId`（UUID），重试时沿用相同值，避免重复添加。返回 `{photo}`。
- `PATCH /api/photos/:id` 接收 JSON，可单独或一起更新 `caption`、`date` 和 `wide`，返回 `{photo}`。说明最多 500 个字符，日期为 `YYYY-MM-DD`，均可用空字符串清除。发送 `{"wide": true}` 让照片占满整行，发送 `{"wide": false}` 恢复普通宽度。
- `PATCH /api/photos/order` 接收 JSON `{ids: [...]}`，需按新顺序包含所有照片各一次。返回 `{photos}`。遇到 409 时先重新加载列表。
- `DELETE /api/photos/:id` 删除照片，返回 `{ok: true}`。失败时可用相同 ID 重试。

- `GET /api/places` 只返回去过的地点和照片关联。`GET /api/places/editor` 需要编辑会话，额外返回想去的地点、便签和版本。旧地点默认已去过。`POST /api/places` 可传入 `planned` 和 `note`，`PATCH /api/places/:id` 传 `planned: false` 可将计划改为公开足迹。
- `GET /api/coffee` 和 `GET /api/records` 返回 `{entries}`。使用 `POST` 和唯一的 `id` 新增，同一 ID 可以重试。在资源路径追加 `/:id`，使用 `PATCH` 提交完整记录或 `DELETE` 删除，两者都要带当前 `revision`，版本冲突返回 409。歌曲的 `photoIds` 与歌曲信息同一事务保存。

错误响应均为 `{error: "原因"}`。
