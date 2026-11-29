import type { SeamFeature, SeamPair } from "./detector";

export interface SeamScanAsset {
	id: string;
	rev: number;
	url: string;
}

export interface SeamScanProgress {
	type: "progress";
	done: number;
	total: number;
	cached: number;
	failed: number;
}

export interface SeamScanDone {
	type: "done";
	pairs: SeamPair[];
	total: number;
	cached: number;
	failed: number;
}

export interface SeamScanError {
	type: "error";
	error: string;
}

export type SeamScanMessage = SeamScanProgress | SeamScanDone | SeamScanError;
export type SeamScanRequest = { assets: SeamScanAsset[] };
export type CachedSeamFeature = SeamFeature;
