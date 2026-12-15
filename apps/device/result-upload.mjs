import { open, readFile, stat } from "node:fs/promises";

/** 慢连接上一次 PUT 太大容易中断；5 MiB 也是 R2 非末尾分块允许的最小值。 */
const SINGLE_PUT_MAX = 5 * 1024 ** 2;
const PREFERRED_PART_BYTES = 5 * 1024 ** 2;

/** 上传处理结果。call 自带网络重试；分块后每次重试最多重传 5 MiB，而不是整个文件。 */
export async function uploadResult(call, base, q, name, key, path) {
	const out = `${base}/out/${name}`;
	const k = `${q}&key=${encodeURIComponent(key)}`;
	const { size } = await stat(path);
	if (size <= SINGLE_PUT_MAX) {
		await call(`${out}?${k}`, { method: "PUT", body: await readFile(path), headers: { "content-type": "application/octet-stream" } });
		return;
	}
	const created = await call(`${out}/mpu?${k}`, { method: "POST", json: { size } });
	// 旧服务端可能返回 20 MiB；它只校验上限，所以设备可以自行缩小分块，无需同步部署。
	const partBytes = Math.min(PREFERRED_PART_BYTES, created.partBytes);
	const parts = [];
	const file = await open(path);
	try {
		for (let n = 1, offset = 0; offset < size; n++, offset += partBytes) {
			const buf = Buffer.alloc(Math.min(partBytes, size - offset));
			await file.read(buf, 0, buf.length, offset);
			parts.push(
				await call(`${out}/mpu/${encodeURIComponent(created.uploadId)}/${n}?${k}`, {
					method: "PUT",
					body: buf,
					headers: { "content-type": "application/octet-stream" },
				}),
			);
		}
	} finally {
		await file.close();
	}
	await call(`${out}/mpu/${encodeURIComponent(created.uploadId)}/complete?${k}`, { method: "POST", json: { parts } });
}

