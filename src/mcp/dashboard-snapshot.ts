import { readFile, realpath, stat } from "node:fs/promises";
import { extname, join, sep } from "node:path";

/**
 * Self-contained snapshot of an objective's dashboard main page for the MCP Apps dashboard view: the
 * live app's `GET /` page when one could be loaded, else `dashboard/index.html`.
 * Local stylesheets and images are inlined; everything else stays as written and simply does not load
 * in the host. Tags are matched with a linear scanner (no HTML parser); unusual markup is skipped and
 * counted, never read from outside the `dashboard/` directory. Page scripts stay unchanged; a fixed
 * height reporter is added.
 */
export const MAX_INDEX_BYTES = 1024 * 1024;
export const MAX_CSS_BYTES = 256 * 1024;
export const MAX_IMAGE_BYTES = 512 * 1024;
export const MAX_IMAGES_TOTAL_BYTES = 2 * 1024 * 1024;
export const MAX_SNAPSHOT_BYTES = 3 * 1024 * 1024;

const IMAGE_MIME_TYPES: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".svg": "image/svg+xml",
};
const CSS_EXTENSIONS: ReadonlySet<string> = new Set([".css"]);
const IMAGE_EXTENSIONS: ReadonlySet<string> = new Set(
	Object.keys(IMAGE_MIME_TYPES),
);

export interface DashboardSnapshot {
	html: string;
	/** Fetch time (`source: "app"`) or mtime of `index.html` (`"file"`), ISO. */
	generatedAt: string;
	source: "app" | "file";
	inlinedAssets: number;
	skippedAssets: number;
}

export type DashboardSnapshotError = "not_generated" | "too_large";

/** HTML the objective's live dashboard app returned for `GET /`. */
export interface AppPage {
	html: string;
	fetchedAt: Date;
}

/** Loads the app page; null when it cannot be used (the loader logs why), so the snapshot falls back to `index.html`. */
export type AppPageLoader = () => Promise<AppPage | null>;

type FileRead =
	| { buffer: Buffer; mtime: Date; real: string }
	| { reason: "missing" | "too_large" };

const MISSING = { reason: "missing" } as const;
const TOO_LARGE = { reason: "too_large" } as const;

function isMissingError(err: unknown): boolean {
	const code = (err as NodeJS.ErrnoException | undefined)?.code;
	return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * Reads a regular file whose realpath lies inside `dir` (a realpath) and whose extension is allowed.
 * "missing" covers everything that makes the file unusable (absent, outside, wrong type or extension);
 * only ENOENT/ENOTDIR are swallowed, any other IO error is thrown.
 */
async function readContained(
	dir: string,
	path: string,
	maxBytes: number,
	extensions: ReadonlySet<string> | null,
): Promise<FileRead> {
	try {
		const real = await realpath(path);
		if (!real.startsWith(dir + sep)) return MISSING;
		if (extensions && !extensions.has(extname(real).toLowerCase()))
			return MISSING;
		const info = await stat(real);
		if (!info.isFile()) return MISSING;
		if (info.size > maxBytes) return TOO_LARGE;
		const buffer = await readFile(real);
		if (buffer.length > maxBytes) return TOO_LARGE;
		return { buffer, mtime: info.mtime, real };
	} catch (err) {
		if (isMissingError(err)) return MISSING;
		throw err;
	}
}

const SCHEME = /^[a-z][a-z0-9+.-]*:/i;

/** A relative reference without scheme, leading `/`, `..` segment, `?`, `#`, backslash or NUL. */
function isLocalReference(ref: string): boolean {
	if (ref === "" || ref.startsWith("/") || SCHEME.test(ref)) return false;
	if (/[?#\\]/.test(ref) || ref.includes("\0")) return false;
	return !ref.split("/").includes("..");
}

interface Attribute {
	name: string;
	value: string;
	quoted: boolean;
	/** Offsets of the value inside the tag text (quotes excluded). */
	valueStart: number;
	valueEnd: number;
}

function parseAttributes(tag: string, nameLength: number): Attribute[] {
	const pattern =
		/([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
	pattern.lastIndex = 1 + nameLength;
	const attributes: Attribute[] = [];
	for (let m = pattern.exec(tag); m; m = pattern.exec(tag)) {
		const quotedValue = m[2] ?? m[3];
		const value = quotedValue ?? m[4] ?? "";
		const quoted = quotedValue !== undefined;
		const valueEnd = m.index + m[0].length - (quoted ? 1 : 0);
		attributes.push({
			name: (m[1] ?? "").toLowerCase(),
			value,
			quoted,
			valueStart: valueEnd - value.length,
			valueEnd,
		});
	}
	return attributes;
}

/** Index after the `>` closing the tag that starts before `from`, honouring quotes; -1 when unterminated. */
function findTagEnd(html: string, from: number): number {
	let quote = "";
	for (let i = from; i < html.length; i++) {
		const ch = html[i];
		if (quote) {
			if (ch === quote) quote = "";
		} else if (ch === '"' || ch === "'") quote = ch;
		else if (ch === ">") return i + 1;
	}
	return -1;
}

interface Inliner {
	dir: string;
	imageBytes: number;
	inlined: number;
	skipped: number;
}

async function inlineStylesheet(
	tag: string,
	ctx: Inliner,
): Promise<string | null> {
	const attributes = parseAttributes(tag, "link".length);
	const rel = attributes.find((a) => a.name === "rel");
	if (!rel || !rel.value.toLowerCase().split(/\s+/).includes("stylesheet"))
		return null;
	const href = attributes.find((a) => a.name === "href");
	if (!href?.quoted || !isLocalReference(href.value)) {
		ctx.skipped++;
		return null;
	}
	const file = await readContained(
		ctx.dir,
		join(ctx.dir, href.value),
		MAX_CSS_BYTES,
		CSS_EXTENSIONS,
	);
	if ("reason" in file) {
		ctx.skipped++;
		return null;
	}
	ctx.inlined++;
	// `</` could close the style element early.
	return `<style>${file.buffer.toString("utf8").replaceAll("</", "<\\/")}</style>`;
}

async function inlineImage(tag: string, ctx: Inliner): Promise<string | null> {
	const src = parseAttributes(tag, "img".length).find((a) => a.name === "src");
	// An embedded data: URI needs no work and is not an asset to count.
	if (!src || /^data:/i.test(src.value)) return null;
	if (!src.quoted || !isLocalReference(src.value)) {
		ctx.skipped++;
		return null;
	}
	const file = await readContained(
		ctx.dir,
		join(ctx.dir, src.value),
		MAX_IMAGE_BYTES,
		IMAGE_EXTENSIONS,
	);
	if (
		"reason" in file ||
		ctx.imageBytes + file.buffer.length > MAX_IMAGES_TOTAL_BYTES
	) {
		ctx.skipped++;
		return null;
	}
	ctx.imageBytes += file.buffer.length;
	ctx.inlined++;
	const mime = IMAGE_MIME_TYPES[extname(file.real).toLowerCase()];
	const dataUri = `data:${mime};base64,${file.buffer.toString("base64")}`;
	return tag.slice(0, src.valueStart) + dataUri + tag.slice(src.valueEnd);
}

/** Realpath of `<objectiveFolder>/dashboard`, or null when absent or resolving outside the objective folder. */
async function resolveDashboardDir(
	objectiveFolder: string,
): Promise<string | null> {
	try {
		const [root, dir] = await Promise.all([
			realpath(objectiveFolder),
			realpath(join(objectiveFolder, "dashboard")),
		]);
		return dir.startsWith(root + sep) ? dir : null;
	} catch (err) {
		if (isMissingError(err)) return null;
		throw err;
	}
}

/** Reports the page height to the view, which accepts it only from this frame. Nothing else. */
const HEIGHT_REPORTER =
	"<script>(function(){var d=document.documentElement;function r(){parent.postMessage({carapaDashboardHeight:d.scrollHeight},'*');}addEventListener('load',r);if(typeof ResizeObserver==='function')new ResizeObserver(r).observe(d);})();</script>";

const BODY_END = /<\/body\s*>/gi;

function insertAt(html: string, index: number, text: string): string {
	return html.slice(0, index) + text + html.slice(index);
}

/** Appends the height reporter before the last `</body>`, or at the end without one. */
function addHeightReporter(html: string): string {
	let last = -1;
	for (const m of html.matchAll(BODY_END)) last = m.index;
	return insertAt(html, last < 0 ? html.length : last, HEIGHT_REPORTER);
}

/** Comment (skipped as a whole) or the start of a `<link>` / `<img>` tag. */
const TAG_START = /<!--[\s\S]*?(?:-->|$)|<(link|img)(?=[\s/>])/gi;

/** Inlines local assets of `source` (read from `dir`, a realpath of `dashboard/`) and adds the height reporter. */
async function snapshotHtml(
	dir: string,
	source: string,
	generatedAt: Date,
	origin: DashboardSnapshot["source"],
): Promise<
	{ snapshot: DashboardSnapshot } | { error: DashboardSnapshotError }
> {
	const ctx: Inliner = { dir, imageBytes: 0, inlined: 0, skipped: 0 };
	let html = "";
	let cursor = 0;
	const tagStart = new RegExp(TAG_START);
	for (let m = tagStart.exec(source); m; m = tagStart.exec(source)) {
		const name = m[1]?.toLowerCase();
		if (!name) continue; // a comment
		const end = findTagEnd(source, m.index + m[0].length);
		if (end < 0) break;
		tagStart.lastIndex = end;
		const tag = source.slice(m.index, end);
		const replacement =
			name === "link"
				? await inlineStylesheet(tag, ctx)
				: await inlineImage(tag, ctx);
		if (replacement === null) continue;
		html += source.slice(cursor, m.index) + replacement;
		cursor = end;
	}
	html += source.slice(cursor);
	html = addHeightReporter(html);

	if (Buffer.byteLength(html, "utf8") > MAX_SNAPSHOT_BYTES)
		return { error: "too_large" };
	return {
		snapshot: {
			html,
			generatedAt: generatedAt.toISOString(),
			source: origin,
			inlinedAssets: ctx.inlined,
			skippedAssets: ctx.skipped,
		},
	};
}

/**
 * Snapshot of the objective's main page: the app page from `loadAppPage` when given and usable,
 * else `dashboard/index.html`. Assets always come from `dashboard/` on disk.
 */
export async function buildDashboardSnapshot(
	objectiveFolder: string,
	loadAppPage?: AppPageLoader,
): Promise<
	{ snapshot: DashboardSnapshot } | { error: DashboardSnapshotError }
> {
	const dir = await resolveDashboardDir(objectiveFolder);
	if (!dir) return { error: "not_generated" };
	const page = await loadAppPage?.();
	if (page) return snapshotHtml(dir, page.html, page.fetchedAt, "app");
	const index = await readContained(
		dir,
		join(dir, "index.html"),
		MAX_INDEX_BYTES,
		null,
	);
	if ("reason" in index)
		return {
			error: index.reason === "too_large" ? "too_large" : "not_generated",
		};
	return snapshotHtml(dir, index.buffer.toString("utf8"), index.mtime, "file");
}
