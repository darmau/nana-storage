# 保存到 Nana

本机使用的 Chrome Manifest V3 扩展。右键网页图片后调用 Nana 的公开图片 URL 导入接口；失败时改用浏览器“复制图片”，在 Nana 页面粘贴并走本地上传。

## 构建和安装

在仓库根目录运行：

```sh
npx pnpm@12.31.0 --filter @nana/extension build
```

然后：

1. 先部署包含扩展支持的 Worker 和网页。
2. 在 Chrome 打开 `chrome://extensions`，开启“开发者模式”。
3. 点“加载已解压的扩展程序”，选择 `apps/extension/dist`。
4. 扩展 ID 必须是 `ljgcbmgfogajkpobdjmjnhcbbiajepdi`。`manifest.json` 中固定的 `key` 保证重新构建后 ID 不变。
5. 点工具栏中的“保存到 Nana”，填写站点地址（例如 `https://photos.example.com`），点“连接”并允许访问这个站点。
6. 连接后即可右键保存。设置和文件夹列表保存在当前 Chrome 配置中。

## Cloudflare Access

真实 API 请求仍使用当前 Chrome 的 Access 登录态。若连接时提示登录，先打开 Nana 完成登录再重试。

Cloudflare Access 应用还需要允许固定扩展来源的 CORS 预检：

- 来源：`chrome-extension://ljgcbmgfogajkpobdjmjnhcbbiajepdi`
- 方法：`GET`、`POST`、`OPTIONS`
- 请求头：`Content-Type`、`X-Requested-With`
- 允许凭据：开启

不要加入 `*`，也不要为扩展关闭 Access 身份验证。如果 Access 在请求到达 Worker 前拦截了 `OPTIONS`，需要在 Access 应用的 CORS 设置里完成上述配置，让预检通过；Worker 自身也会再次检查来源、方法和路径。

## 使用

- 在图片上右键 →“保存到 Nana”→“保存到上次位置”，首次默认为根目录。升级后沿用原先选择的文件夹。
- 展开“选择文件夹”逐级选择。点击末级文件夹即可保存，带子目录的文件夹可选“保存到此文件夹”。只有导入成功才更新上次位置。
- 浏览器启动或打开插件时会刷新文件夹列表，也可点击“刷新文件夹”。
- 链接无法下载时，在原网页右键图片 →“复制图片”，点击失败通知打开目标文件夹，再按 `Cmd/Ctrl + V`。
- 粘贴上传复用 Nana 本地上传队列。浏览器复制图片可能重新编码，原始格式、文件名和 EXIF 不保证保留。

扩展不会读取浏览历史或网页内容。只有点击“连接”时才请求所填 Nana 站点的访问权限；图片字节默认由 Nana Worker 从公开 URL 获取。
