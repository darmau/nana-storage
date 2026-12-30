import { test } from "node:test";
import assert from "node:assert/strict";
import { videoProfile, matchesVideo, needsHeifRetry } from "../video-check.mjs";

const v = { codec_type: "video", codec_name: "h264", pix_fmt: "yuv420p", width: 640, height: 480, duration: "12" };
const a = { codec_type: "audio", channels: 2, duration: "12" };
test("preserves unsupported tracks, chapters, HDR and high bit depth", () => {
	for (const streams of [[v, v], [v, a, a], [v, { codec_type: "subtitle" }], [{ ...v, color_transfer: "smpte2084" }],
		[{ ...v, pix_fmt: "yuv420p10le" }], [v, { ...a, channels: 6 }]]) assert.equal(videoProfile({ streams }), null);
	assert.equal(videoProfile({ streams: [v], chapters: [{}] }), null);
});
test("checks rotated dimensions, codec, duration and audio", () => {
	const input = videoProfile({ streams: [{ ...v, side_data_list: [{ rotation: -90 }] }, a] });
	const out = videoProfile({ streams: [{ ...v, codec_name: "hevc", width: 480, height: 640 }, a] });
	assert.ok(matchesVideo(input, out));
	for (const patch of [{ width: 640 }, { duration: 8 }, { channels: 0 }, { audioDuration: 6 }, { codec: "h264" }])
		assert.ok(!matchesVideo(input, { ...out, ...patch }));
});
test("only retries the known ipco child limit", () => {
	assert.ok(needsHeifRetry("Security limit exceeded: Maximum number of child boxes (100) in 'ipco' box exceeded"));
	assert.ok(!needsHeifRetry("Security limit exceeded: image too large"));
});
