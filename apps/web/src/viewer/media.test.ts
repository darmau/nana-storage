import { describe, expect, it } from "vitest";
import { rotateFaceBox } from "./media";

describe("rotateFaceBox", () => {
	const b = { x: 0.1, y: 0.2, w: 0.3, h: 0.4 };
	const close = (a: object, e: object) => Object.entries(e).forEach(([k, v]) => expect((a as Record<string, number>)[k]).toBeCloseTo(v));
	it("0° 不变", () => expect(rotateFaceBox(b, 0)).toEqual(b));
	it("顺时针 90°：左上角到右上角", () => close(rotateFaceBox(b, 90), { x: 0.4, y: 0.1, w: 0.4, h: 0.3 }));
	it("180°", () => close(rotateFaceBox(b, 180), { x: 0.6, y: 0.4, w: 0.3, h: 0.4 }));
	it("270°", () => close(rotateFaceBox(b, 270), { x: 0.2, y: 0.6, w: 0.4, h: 0.3 }));
	it("转四次回到原处", () => close([90, 90, 90, 90].reduce((r, d) => rotateFaceBox(r, d), b), b));
});
