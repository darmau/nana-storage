import { describe, expect, it } from "vitest";
import { chooseRepresentatives, planFaceCleanup, representativeGroups, type CleanupVectorFace } from "../src/face-cleanup";

const vector = (x: number, y: number): Float32Array => {
	const n = Math.hypot(x, y);
	return Float32Array.from([x / n, y / n]);
};
const face = (id: string, x: number, y: number, quality = 100, assigned = 1): CleanupVectorFace => ({ id, vector: vector(x, y), quality, assigned });
const decisions = (items: ReturnType<typeof planFaceCleanup>) => Object.fromEntries(items!.map((p) => [p.faceId, p.decision]));

describe("face cleanup representatives", () => {
	it("selects diverse identities instead of only the sharpest similar faces", () => {
		const faces = [
			face("a1", 1, 0, 1000),
			face("a2", 1, 0.01, 900),
			face("a3", 1, -0.01, 800),
			face("b1", 0, 1, 700),
			face("c1", -1, 0, 600),
		];
		const reps = chooseRepresentatives(faces, new Set(), 3);
		expect(reps.map((f) => f.id)).toEqual(["a1", "c1", "b1"]);
		expect(chooseRepresentatives(faces, new Set(["a1", "c1", "b1"]), 3).map((f) => f.id)).toEqual(["a2", "a3"]);

		const groups = representativeGroups(faces, reps);
		expect(groups.find((g) => g.faceId === "a1")).toMatchObject({ count: 3, sampleIds: ["a1", "a2", "a3"] });
		expect(groups.find((g) => g.faceId === "b1")).toMatchObject({ count: 1, sampleIds: ["b1"] });
	});
});

describe("face cleanup plan", () => {
	it("uses positive and negative anchors, preserves unanswered manual labels, and leaves borderline faces for review", () => {
		const faces = [
			face("positive", 1, 0),
			face("same", 1, 0.01),
			face("negative", 0, 1),
			face("other", 0, 0.99),
			face("far", -1, 0),
			face("borderline", 1, 1),
			face("manual", 0, 1, 100, 2),
		];
		const plan = planFaceCleanup(faces, new Map([["positive", true], ["negative", false]]), new Set());
		expect(decisions(plan)).toEqual({
			positive: "anchor",
			same: "keep",
			negative: "remove",
			other: "remove",
			far: "remove",
			borderline: "uncertain",
			manual: "keep",
		});
	});

	it("uses existing anchors and allows a new review to override an old manual label", () => {
		const faces = [face("anchor", 1, 0, 100, 2), face("old-manual", 0, 1, 100, 2), face("near", 1, 0.02)];
		const plan = planFaceCleanup(faces, new Map([["old-manual", false]]), new Set(["anchor"]));
		expect(decisions(plan)).toEqual({ anchor: "keep", "old-manual": "remove", near: "keep" });
	});

	it("requires at least one usable positive anchor", () => {
		expect(planFaceCleanup([face("a", 1, 0)], new Map([["a", false]]), new Set())).toBeNull();
	});
});
