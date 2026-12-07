import { access, realpath } from "node:fs/promises";
import { join } from "node:path";
import { config } from "../config";
import { ensureDashboard } from "../dashboard-manager";
import { logger } from "../logger";
import { type AppPageLoader, MAX_INDEX_BYTES } from "./dashboard-snapshot";

/** Covers starting the app and fetching its page. */
const APP_PAGE_TIMEOUT_MS = 10_000;

export type AppPageFallbackReason =
	| "app_start_failed"
	| "app_timeout"
	| "app_status"
	| "app_type"
	| "app_too_large"
	| "app_fetch_failed";

class AppPageError extends Error {
	constructor(readonly reason: AppPageFallbackReason) {
		super(reason);
	}
}

export interface AppPageOptions {
	/** Defaults to `config.GROUP_DIR`. */
	groupDir?: string;
	ensure?: (objectiveId: string, projectId: string) => Promise<number>;
	timeoutMs?: number;
}

function isMissingError(err: unknown): boolean {
	const code = (err as NodeJS.ErrnoException | undefined)?.code;
	return code === "ENOENT" || code === "ENOTDIR";
}

/** Reads at most `MAX_INDEX_BYTES` of the body; cancels the stream and refuses once it is exceeded. */
async function readLimitedBody(res: Response): Promise<string> {
	const declared = Number(res.headers.get("content-length"));
	if (Number.isFinite(declared) && declared > MAX_INDEX_BYTES) {
		await res.body?.cancel().catch(() => {});
		throw new AppPageError("app_too_large");
	}
	const chunks: Uint8Array[] = [];
	let total = 0;
	const reader = res.body?.getReader();
	if (reader) {
		for (let r = await reader.read(); !r.done; r = await reader.read()) {
			total += r.value.byteLength;
			if (total > MAX_INDEX_BYTES) {
				await reader.cancel().catch(() => {});
				throw new AppPageError("app_too_large");
			}
			chunks.push(r.value);
		}
	}
	return Buffer.concat(chunks).toString("utf8");
}

async function fetchAppPage(
	objectiveId: string,
	projectId: string,
	ensure: NonNullable<AppPageOptions["ensure"]>,
	signal: AbortSignal,
): Promise<string> {
	const timedOut = new Promise<never>((_, reject) =>
		signal.addEventListener(
			"abort",
			() => reject(new AppPageError("app_timeout")),
			{ once: true },
		),
	);
	let port: number;
	try {
		port = await Promise.race([ensure(objectiveId, projectId), timedOut]);
	} catch (err) {
		throw err instanceof AppPageError
			? err
			: new AppPageError("app_start_failed");
	}
	try {
		return await Promise.race([
			(async () => {
				// No authorization or cookie header: the app is agent-written code.
				const res = await fetch(`http://localhost:${port}/`, {
					redirect: "manual",
					signal,
				});
				if (res.status !== 200) {
					await res.body?.cancel().catch(() => {});
					throw new AppPageError("app_status");
				}
				if (
					!(res.headers.get("content-type") ?? "")
						.toLowerCase()
						.startsWith("text/html")
				) {
					await res.body?.cancel().catch(() => {});
					throw new AppPageError("app_type");
				}
				return readLimitedBody(res);
			})(),
			timedOut,
		]);
	} catch (err) {
		if (err instanceof AppPageError) throw err;
		throw new AppPageError(signal.aborted ? "app_timeout" : "app_fetch_failed");
	}
}

/**
 * Loader of the live app's `GET /` page, or null when the objective has no app to load: no
 * `dashboard/app.ts`, or a folder other than the one `startDashboard` spawns from
 * (`<groupDir>/objectives/<id>`). The loader returns null and logs one warning when the page is unusable.
 */
export async function appPageLoaderFor(
	objectiveFolder: string,
	objectiveId: string,
	projectId: string,
	options: AppPageOptions = {},
): Promise<AppPageLoader | null> {
	const {
		groupDir = config.GROUP_DIR,
		ensure = ensureDashboard,
		timeoutMs = APP_PAGE_TIMEOUT_MS,
	} = options;
	try {
		await access(join(objectiveFolder, "dashboard", "app.ts"));
		const [folder, appFolder] = await Promise.all([
			realpath(objectiveFolder),
			realpath(join(groupDir, "objectives", objectiveId)),
		]);
		if (folder !== appFolder) return null;
	} catch (err) {
		if (isMissingError(err)) return null;
		throw err;
	}
	return async () => {
		try {
			const html = await fetchAppPage(
				objectiveId,
				projectId,
				ensure,
				AbortSignal.timeout(timeoutMs),
			);
			return { html, fetchedAt: new Date() };
		} catch (err) {
			const reason: AppPageFallbackReason =
				err instanceof AppPageError ? err.reason : "app_fetch_failed";
			logger.warn(
				{ objectiveId, reason },
				"Dashboard app page unusable, falling back to index.html",
			);
			return null;
		}
	};
}
