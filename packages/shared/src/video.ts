/**
 * 判断一个视频是否已经是 HEVC 编码（H.265）。参数是 exiftool -json -n 的输出（扁平标量）。
 *
 * 只存 HEVC 的部署里，非 HEVC 视频在处理时会被转成 HEVC 再替换原件；这个判断决定要不要转。
 * 和设备端共用：这个文件不能 import 任何东西、只能用可擦除的 TS 语法（设备端用 Node 直接加载，见 group.ts）。
 */
export function isHevcVideo(meta: Record<string, unknown>): boolean {
	// MP4 / MOV：exiftool 给 CompressorID（hvc1 / hev1 / avc1 / mp4v……）；Matroska：VideoCodecID（V_MPEGH/ISO/HEVC）
	const id = String(meta.CompressorID ?? meta.VideoCodecID ?? "").toLowerCase();
	if (id) {
		if (["hvc1", "hev1", "dvh1", "dvhe"].includes(id)) return true;
		if (id.includes("hevc") || id.includes("h.265") || id.includes("h265")) return true;
		return false;
	}
	// 少数封装只给 CompressorName（比如 "HEVC" / "HVC1"）
	const name = String(meta.CompressorName ?? "").toLowerCase();
	return name.includes("hevc") || name.includes("h.265") || name.includes("h265");
}
