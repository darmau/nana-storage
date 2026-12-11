/**
 * 人物整理的纯向量计算。输入的 vector 必须已经 L2 归一化，点积就是余弦相似度。
 * 这里不访问 D1 / Vectorize：只处理一个人物，避免全库两两比较，也便于用混合人物做单元测试。
 */

export const FACE_CLEANUP_REPRESENTATIVES = 12;
export const FACE_CLEANUP_GROUP_SAMPLES = 3;
/** 差异性抽样只从质量较好的候选池里进行，避免模糊、误检测的脸总被选成离群代表。 */
export const FACE_CLEANUP_CANDIDATE_POOL = 240;
/** 自动清理比归入更保守：明确异类才移出，其余低分样本留作下一轮人工审核。 */
export const FACE_CLEANUP_REMOVE_POSITIVE = 0.35;
export const FACE_CLEANUP_REMOVE_NEGATIVE = 0.45;
export const FACE_CLEANUP_KEEP_POSITIVE = 0.5;
export const FACE_CLEANUP_MARGIN = 0.05;

export interface CleanupVectorFace {
	id: string;
	quality: number;
	assigned: number;
	vector: Float32Array;
}

function similarity(a: ArrayLike<number>, b: ArrayLike<number>): number {
	let sum = 0;
	for (let i = 0; i < a.length; i++) sum += a[i]! * b[i]!;
	return sum;
}

/**
 * 从最清晰的脸开始，用 farthest-point sampling 逐张选出与已有代表最不相似的脸。
 * 这样混合进来的不同身份、年龄和拍摄角度更可能浮出来，而不是只显示同一批高质量近照。
 */
export function chooseRepresentatives<T extends CleanupVectorFace>(
	faces: T[],
	excluded: ReadonlySet<string>,
	limit = FACE_CLEANUP_REPRESENTATIVES,
): T[] {
	const pool = faces
		.filter((f) => !excluded.has(f.id))
		.sort((a, b) => b.quality - a.quality || a.id.localeCompare(b.id))
		.slice(0, FACE_CLEANUP_CANDIDATE_POOL);
	if (!pool.length) return [];
	const selected = [pool[0]!];
	const nearest = new Map<string, number>();
	for (const f of pool.slice(1)) nearest.set(f.id, similarity(f.vector, selected[0]!.vector));
	while (selected.length < Math.min(limit, pool.length)) {
		let next: T | undefined;
		let distance = -Infinity;
		for (const f of pool) {
			if (selected.some((s) => s.id === f.id)) continue;
			// 余弦距离 = 1 - 相似度；选离当前所有代表都最远的一张。
			const d = 1 - nearest.get(f.id)!;
			if (d > distance || (d === distance && f.id < next!.id)) {
				next = f;
				distance = d;
			}
		}
		if (!next) break;
		selected.push(next);
		for (const f of pool) {
			if (selected.some((s) => s.id === f.id)) continue;
			nearest.set(f.id, Math.max(nearest.get(f.id)!, similarity(f.vector, next.vector)));
		}
	}
	return selected;
}

export interface RepresentativeGroup {
	faceId: string;
	/** 最接近这张代表脸的成员数（包括代表脸自己）。 */
	count: number;
	/** 与代表最相似的几张脸，帮助用户避免只凭一张异常照片判断整组。 */
	sampleIds: string[];
}

/** 把成员分给最相似的代表脸；只计算 成员数 × 代表数，不做成员之间的平方级比较。 */
export function representativeGroups<T extends CleanupVectorFace>(faces: T[], representatives: T[]): RepresentativeGroup[] {
	const groups = new Map<string, { count: number; samples: { id: string; score: number }[] }>(
		representatives.map((r) => [r.id, { count: 0, samples: [] }]),
	);
	for (const f of faces) {
		let best: T | undefined;
		let bestScore = -Infinity;
		for (const r of representatives) {
			const score = similarity(f.vector, r.vector);
			if (score > bestScore) {
				best = r;
				bestScore = score;
			}
		}
		if (!best) continue;
		const group = groups.get(best.id)!;
		group.count++;
		group.samples.push({ id: f.id, score: bestScore });
	}
	return representatives.map((r) => {
		const group = groups.get(r.id)!;
		group.samples.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
		return { faceId: r.id, count: group.count, sampleIds: group.samples.slice(0, FACE_CLEANUP_GROUP_SAMPLES).map((s) => s.id) };
	});
}

export type CleanupDecision = "anchor" | "keep" | "remove" | "uncertain";
export interface CleanupPlanItem {
	faceId: string;
	decision: CleanupDecision;
	positive: number;
	negative: number;
}

/**
 * 根据新回答和已有锚点制定清理计划。手动指定且本次没有重新判断的脸保持不变。
 * 明确接近负样本、或离所有正样本都很远的自动成员才移出；其余边界样本标成 uncertain，不强行归类。
 */
export function planFaceCleanup(
	faces: CleanupVectorFace[],
	answers: ReadonlyMap<string, boolean>,
	existingAnchors: ReadonlySet<string>,
	manualAssigned = 2,
): CleanupPlanItem[] | null {
	const positives = new Set(existingAnchors);
	for (const [id, correct] of answers) if (correct) positives.add(id);
	if (!positives.size) return null;
	const negatives = new Set([...answers].filter(([, correct]) => !correct).map(([id]) => id));
	const byId = new Map(faces.map((f) => [f.id, f]));
	const positiveFaces = [...positives].flatMap((id) => byId.get(id) ?? []);
	const negativeFaces = [...negatives].flatMap((id) => byId.get(id) ?? []);
	if (!positiveFaces.length) return null;

	return faces.map((f) => {
		let positive = -1;
		let negative = -1;
		for (const p of positiveFaces) positive = Math.max(positive, similarity(f.vector, p.vector));
		for (const n of negativeFaces) negative = Math.max(negative, similarity(f.vector, n.vector));
		if (answers.get(f.id) === true) return { faceId: f.id, decision: "anchor", positive, negative };
		if (answers.get(f.id) === false) return { faceId: f.id, decision: "remove", positive, negative };
		if (existingAnchors.has(f.id) || f.assigned === manualAssigned) return { faceId: f.id, decision: "keep", positive, negative };
		if (negative >= FACE_CLEANUP_REMOVE_NEGATIVE && negative > positive + FACE_CLEANUP_MARGIN)
			return { faceId: f.id, decision: "remove", positive, negative };
		if (positive < FACE_CLEANUP_REMOVE_POSITIVE) return { faceId: f.id, decision: "remove", positive, negative };
		if (positive < FACE_CLEANUP_KEEP_POSITIVE || negative > positive - FACE_CLEANUP_MARGIN)
			return { faceId: f.id, decision: "uncertain", positive, negative };
		return { faceId: f.id, decision: "keep", positive, negative };
	});
}
