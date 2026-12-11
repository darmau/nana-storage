/**
 * 原件的 R2 key 前缀：
 *   oa/  普通照片（kind = photo）的原件，含 RAW、压缩后的原件（c-）、拼接 / 切割生成的原件（m-）
 *   o/   视频和 Live Photo 的原件（含 live_video 和 Live Photo 海报 lp-）
 *
 * 普通大图的原图上传处理完之后几乎不会再读（平时只看缩略图 / 预览），单独放在 oa/ 下，
 * 可以给这个前缀配 R2 生命周期规则，到期自动转成 Infrequent Access 省存储费；
 * 视频和 Live Photo 播放时要读原件，留在标准存储。
 * 读取、下载、删除都按 D1 里的 r2_key 走，不依赖前缀。
 */
export const originalPrefix = (kind: string) => (kind === "photo" ? "oa" : "o");

export const originalKey = (kind: string, assetId: string, fileId: string) => `${originalPrefix(kind)}/${assetId}/${fileId}`;
