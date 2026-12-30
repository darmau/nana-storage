// Keep the original whenever the single-video + optional AAC profile cannot
// represent every track. In particular, do not discard subtitles or metadata tracks.
export function videoProfile(info) {
	const streams = info.streams ?? [];
	const videos = streams.filter(s => s.codec_type === "video");
	const audio = streams.filter(s => s.codec_type === "audio");
	const v = videos[0];
	if (videos.length !== 1 || audio.length > 1 || streams.length !== 1 + audio.length) return null;
	if (info.chapters?.length || v.disposition?.attached_pic || !["yuv420p", "yuvj420p"].includes(v.pix_fmt)) return null;
	if (["smpte2084", "arib-std-b67"].includes(v.color_transfer) || v.color_primaries === "bt2020") return null;
	const rotation = Number(v.side_data_list?.find(s => s.rotation != null)?.rotation ?? v.tags?.rotate ?? 0);
	const duration = Number(v.duration ?? info.format?.duration);
	const channels = audio.length ? Number(audio[0].channels) : 0;
	if (!(duration > 0 && Number.isFinite(duration)) || !(v.width > 0 && v.height > 0) || rotation % 90 !== 0) return null;
	if (audio.length && ![1, 2].includes(channels)) return null;
	const [width, height] = rotation % 180 ? [v.height, v.width] : [v.width, v.height];
	return { width, height, channels, duration, audioDuration: Number(audio[0]?.duration ?? info.format?.duration), codec: v.codec_name };
}

export function matchesVideo(input, output) {
	if (!input || !output || output.codec !== "hevc") return false;
	const close = (a, b) => Math.abs(a - b) <= Math.min(0.25, a * 0.05);
	return input.width === output.width && input.height === output.height && input.channels === output.channels
		&& close(input.duration, output.duration) && (!input.channels || close(input.audioDuration, output.audioDuration));
}

export function needsHeifRetry(message) {
	return /Maximum number of child boxes \(100\) in ['"]ipco['"] box exceeded/i.test(message);
}
