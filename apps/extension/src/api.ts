import { folderListFromResponse } from "./lib";

export class NanaError extends Error {
	constructor(
		readonly status: number,
		readonly code: string,
	) {
		super(code);
	}

	get auth() {
		return this.status === 401 || this.status === 403 || this.code === "auth";
	}
}

export async function nanaFetch(origin: string, path: string, init: RequestInit = {}): Promise<Response> {
	try {
		return await fetch(new URL(`/api${path}`, origin), { ...init, credentials: "include" });
	} catch {
		throw new NanaError(0, "network");
	}
}

export async function jsonResponse<T>(response: Response): Promise<T> {
	const text = await response.text();
	let body: unknown = null;
	try {
		body = text ? JSON.parse(text) : null;
	} catch {
		throw new NanaError(response.status, "auth");
	}
	if (!response.ok) {
		const code = typeof body === "object" && body && "error" in body ? String(body.error) : `HTTP ${response.status}`;
		throw new NanaError(response.status, code);
	}
	return body as T;
}

export async function fetchFolders(origin: string) {
	return folderListFromResponse(await jsonResponse(await nanaFetch(origin, "/folders")));
}
