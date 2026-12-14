import type { InferenceSession } from "onnxruntime-web";
// ?url 只引入 URL 字符串：vite 把模型分片和 wasm 输出成带 hash 的 /assets/ 静态资源，全部自托管，不引外部 CDN。
// 模型由 scripts/fetch-lama.mjs 构建期下载（和 apps/processor/Dockerfile 同一个地址与校验和）。
// Workers Assets 单文件上限 25 MiB：62 MB 的模型切成 ≤20 MiB 的分片，这里并行下载后拼回完整模型。
const partUrls = import.meta.glob("../assets/lama-parts/*.onnx", { query: "?url", import: "default", eager: true }) as Record<string, string>;
const modelParts = Object.keys(partUrls).sort().map((k) => partUrls[k]!);
// wasm 二进制和加载胶水从包的导出子路径引入（exports 不允许直接写 dist/ 路径，这两个子路径就是 dist 里的同名文件）
import ortMjsUrl from "onnxruntime-web/ort-wasm-simd-threaded.mjs?url";
import ortWasmUrl from "onnxruntime-web/ort-wasm-simd-threaded.wasm?url";
import { MASK_TILE } from "./inpaint";

/**
 * LaMa 修复模型的 onnxruntime-web 会话（懒加载）：整个 ort 用动态 import，
 * 只在编辑器打码模式第一次需要时加载，不进首屏 bundle。
 * 用 CPU（wasm）子路径 "onnxruntime-web/wasm"：默认入口还带 WebGPU/WebGL，会额外引用约 28 MB 的 jsep wasm，这里用不到。
 * 页面没有 COOP/COEP，不能用多线程：numThreads = 1；simd 打开。
 * 模型只下载一次（fetch 后长期缓存），失败时重置单例，下次调用重试。
 */

export type LamaState = "idle" | "loading" | "ready" | "failed";

let state: LamaState = "idle";
let sessionPromise: Promise<InferenceSession> | null = null;

/** 当前模型状态：Editor 据此区分“还没加载好 / 正在算”和“失败退回毛玻璃”。 */
export function lamaStatus(): { state: LamaState } {
	return { state };
}

function getSession(): Promise<InferenceSession> {
	sessionPromise ??= (async () => {
		state = "loading";
		const ort = await import("onnxruntime-web/wasm");
		ort.env.wasm.numThreads = 1;
		ort.env.wasm.simd = true;
		// 对象形式分别指定 .wasm 和 .mjs 的 URL（该版本支持 { wasm, mjs }，见 onnxruntime-common 的 WasmFilePaths）
		ort.env.wasm.wasmPaths = { wasm: ortWasmUrl, mjs: ortMjsUrl };
		const res = await Promise.all(
			modelParts.map(async (url) => {
				const r = await fetch(url);
				if (!r.ok) throw new Error(`lama model: HTTP ${r.status}`);
				return r.arrayBuffer();
			}),
		);
		if (!res.length) throw new Error("lama model: no parts (run scripts/fetch-lama.mjs)");
		const model = new Uint8Array(res.reduce((n, b) => n + b.byteLength, 0));
		let off = 0;
		for (const b of res) {
			model.set(new Uint8Array(b), off);
			off += b.byteLength;
		}
		return ort.InferenceSession.create(model.buffer, { executionProviders: ["wasm"], graphOptimizationLevel: "all" });
	})().then(
		(session) => {
			state = "ready";
			return session;
		},
		(e) => {
			// 失败重置单例：下次调用重新加载
			sessionPromise = null;
			state = "failed";
			throw e;
		},
	);
	return sessionPromise;
}

/** 一块 512 瓦片：输入 [1,4,512,512] float32（inpaint.ts 的 packTile），输出 [1,3,512,512] 0–1。 */
export async function runTile(input: Float32Array): Promise<Float32Array> {
	const session = await getSession();
	const ort = await import("onnxruntime-web/wasm");
	const res = await session.run({ input: new ort.Tensor("float32", input, [1, 4, MASK_TILE, MASK_TILE]) });
	const output = res.output;
	if (!output) throw new Error("lama: missing output");
	return output.data instanceof Float32Array ? output.data : Float32Array.from(output.data as ArrayLike<number>);
}