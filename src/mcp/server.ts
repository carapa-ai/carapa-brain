import { randomUUID } from "node:crypto";
import {
	type CallToolResult,
	createMcpHandler,
	isLegacyRequest,
	McpServer,
	WebStandardStreamableHTTPServerTransport,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { readAppVersion } from "../app-version";
import { config } from "../config";
import { logger } from "../logger";
import { HOST_PROBE_HTML, HOST_PROBE_URI } from "./apps/host-probe";
import {
	OBJECTIVE_DASHBOARD_HTML,
	OBJECTIVE_DASHBOARD_URI,
} from "./apps/objective-dashboard";
import {
	OBJECTIVE_OVERVIEW_HTML,
	OBJECTIVE_OVERVIEW_URI,
} from "./apps/objective-overview";
import { MCP_APP_MIME_TYPE } from "./apps/shared";
import { appPageLoaderFor } from "./dashboard-app-page";
import { buildDashboardSnapshot } from "./dashboard-snapshot";
import {
	getObjectiveForDashboard,
	getObjectiveOverview,
	listObjectives,
	type ObjectiveLookupError,
} from "./objectives";

const LOOKUP_ERROR_MESSAGES: Record<ObjectiveLookupError, string> = {
	not_found: "Objective not found",
	ambiguous: "Objective ID exists in several projects; pass project_id",
	state_unavailable: "Objective state is unavailable",
};

const READ_ONLY = { readOnlyHint: true } as const;

const probeText = z.string().max(200);
const HOST_PROBE_REPORT = z.strictObject({
	probeId: z.string().uuid(),
	host: z.strictObject({
		name: probeText.optional(),
		version: probeText.optional(),
		platform: probeText.optional(),
		userAgent: probeText.optional(),
	}),
	checks: z
		.array(
			z.strictObject({
				id: z.string().regex(/^[a-z0-9_]{1,40}$/),
				result: z.enum(["pass", "fail", "skip"]),
				detail: probeText.optional(),
			}),
		)
		.max(40),
});

const json = (value: unknown): CallToolResult => ({
	content: [{ type: "text", text: JSON.stringify(value) }],
});

/**
 * Second content item of `get_objective_overview`. `/mcp` is stateless and cannot tell MCP Apps hosts
 * from other clients, so every client gets it.
 */
const OVERVIEW_VIEW_HINT =
	"The user already sees this objective as an interactive overview above this message. Do not repeat it as a table; refer to it or answer follow-up questions instead.";

/** Second content item of `show_objective_dashboard`; sent to every client for the same reason. */
const DASHBOARD_VIEW_HINT =
	"The user already sees this objective's dashboard above this message. You cannot see it. Do not describe it as missing. Do not save the dashboard HTML to a file, and do not open, serve or recreate it yourself (no browser, preview pane or local server); the view above is the dashboard. Refer to it or answer follow-up questions instead.";

const DASHBOARD_ERROR_MESSAGES = {
	not_generated: "Dashboard not generated yet",
	too_large: "Dashboard too large to show",
} as const;

/**
 * Text of `probe_mcp_apps_host`. The model cannot see the view, so without this it says no view was
 * shown or builds its own. Sent to every client (the stateless `/mcp` cannot tell hosts apart).
 */
const PROBE_VIEW_HINT =
	"MCP Apps host probe. If this client supports MCP Apps, the user now sees a probe results table above this message that you cannot see. Do not say that no view was shown. Do not open, read, serve or recreate the view yourself. The view sends its results into your context when the host allows it; if they do not appear, ask the user for the results.";

const failure = (message: string): CallToolResult => ({
	isError: true,
	content: [{ type: "text", text: message }],
});

/** Run a tool body; an unexpected failure is logged and reported without internals (paths). */
async function guarded(
	tool: string,
	body: () => Promise<CallToolResult>,
): Promise<CallToolResult> {
	try {
		return await body();
	} catch (err) {
		logger.error({ err, tool }, "MCP tool failed");
		return failure("Internal error");
	}
}

export function createMcpServer(version: string): McpServer {
	const server = new McpServer({ name: "carapa-brain", version });

	server.registerTool(
		"list_objectives",
		{
			description:
				"List objectives (id, project, title, status, progress, deadline, last assessment). Sorted by project then objective ID, at most 200 entries; `total` counts all, `skipped` counts objectives whose state.json is missing or unreadable.",
			inputSchema: {
				project_id: z
					.string()
					.min(1)
					.max(200)
					.optional()
					.describe("Only objectives of this project"),
			},
			annotations: READ_ONLY,
		},
		({ project_id }) =>
			guarded("list_objectives", async () =>
				json(await listObjectives(config.GROUP_DIR, project_id)),
			),
	);

	server.registerTool(
		"get_objective_overview",
		{
			description:
				"Overview of one objective: summary fields, scalar metrics (max 30 keys, strings cut to 200 chars), the 10 newest event types with timestamps, and the latest report filename and timestamp. No event payloads or report content.",
			inputSchema: {
				objective_id: z.string().min(1).max(200).describe("Objective ID"),
				project_id: z
					.string()
					.min(1)
					.max(200)
					.optional()
					.describe("Project of the objective, to disambiguate"),
			},
			annotations: READ_ONLY,
			_meta: { ui: { resourceUri: OBJECTIVE_OVERVIEW_URI } },
		},
		({ objective_id, project_id }) =>
			guarded("get_objective_overview", async () => {
				const result = await getObjectiveOverview(
					config.GROUP_DIR,
					objective_id,
					project_id,
				);
				return "error" in result
					? failure(LOOKUP_ERROR_MESSAGES[result.error])
					: {
							content: [
								...json(result.overview).content,
								{ type: "text", text: OVERVIEW_VIEW_HINT },
							],
						};
			}),
	);

	server.registerTool(
		"show_objective_dashboard",
		{
			description:
				"Shows the objective's dashboard main page in an MCP Apps view as a snapshot: the page its live dashboard app (dashboard/app.ts) returns for GET /, else the generated dashboard/index.html (structuredContent.source is 'app' or 'file'). Local stylesheets and images are inlined from dashboard/, only the main page is shown (no sub-pages). The dashboard's scripts run isolated from the view, with no network access. The model receives a one-line summary; the snapshot HTML is in structuredContent for the view.",
			inputSchema: {
				objective_id: z.string().min(1).max(200).describe("Objective ID"),
				project_id: z
					.string()
					.min(1)
					.max(200)
					.optional()
					.describe("Project of the objective, to disambiguate"),
			},
			annotations: READ_ONLY,
			_meta: { ui: { resourceUri: OBJECTIVE_DASHBOARD_URI } },
		},
		({ objective_id, project_id }) =>
			guarded("show_objective_dashboard", async () => {
				const target = await getObjectiveForDashboard(
					config.GROUP_DIR,
					objective_id,
					project_id,
				);
				if ("error" in target)
					return failure(LOOKUP_ERROR_MESSAGES[target.error]);
				const { summary } = target;
				const built = await buildDashboardSnapshot(
					target.folder,
					(await appPageLoaderFor(
						target.folder,
						summary.objectiveId,
						summary.projectId,
					)) ?? undefined,
				);
				if ("error" in built)
					return failure(DASHBOARD_ERROR_MESSAGES[built.error]);
				const { html, generatedAt, source, inlinedAssets, skippedAssets } =
					built.snapshot;
				return {
					content: [
						...json({
							objectiveId: summary.objectiveId,
							projectId: summary.projectId,
							title: summary.title,
							status: summary.status,
							progress: summary.progress,
							dashboardGeneratedAt: generatedAt,
						}).content,
						{ type: "text", text: DASHBOARD_VIEW_HINT },
					],
					structuredContent: {
						html,
						generatedAt,
						source,
						inlinedAssets,
						skippedAssets,
					},
				};
			}),
	);

	server.registerTool(
		"probe_mcp_apps_host",
		{
			description:
				"Diagnostic: opens a view that checks which MCP Apps features this host supports and reports the result to the brain log. Takes no input.",
			annotations: READ_ONLY,
			_meta: { ui: { resourceUri: HOST_PROBE_URI } },
		},
		() => {
			const probeId = randomUUID();
			logger.info({ probeId }, "MCP Apps host probe requested");
			return {
				content: [
					{
						type: "text",
						text: PROBE_VIEW_HINT,
					},
				],
				structuredContent: { probeId },
			};
		},
	);

	server.registerTool(
		"report_host_probe",
		{
			description:
				"Used by the host probe view only: logs the probe results once. Writes no file and emits no event.",
			inputSchema: HOST_PROBE_REPORT,
			annotations: READ_ONLY,
			_meta: { ui: { visibility: ["app"] } },
		},
		({ probeId, host, checks }) => {
			logger.info({ probeId, host, checks }, "MCP Apps host probe result");
			return { content: [{ type: "text", text: "recorded" }] };
		},
	);

	const viewMeta = { ui: { prefersBorder: true } };
	server.registerResource(
		"objective-overview",
		OBJECTIVE_OVERVIEW_URI,
		{
			title: "Objective overview",
			description: "Read-only MCP Apps view of get_objective_overview.",
			mimeType: MCP_APP_MIME_TYPE,
			_meta: viewMeta,
		},
		() => ({
			contents: [
				{
					uri: OBJECTIVE_OVERVIEW_URI,
					mimeType: MCP_APP_MIME_TYPE,
					text: OBJECTIVE_OVERVIEW_HTML,
					_meta: viewMeta,
				},
			],
		}),
	);

	server.registerResource(
		"objective-dashboard",
		OBJECTIVE_DASHBOARD_URI,
		{
			title: "Objective dashboard",
			description: "Read-only MCP Apps view of show_objective_dashboard.",
			mimeType: MCP_APP_MIME_TYPE,
			_meta: viewMeta,
		},
		() => ({
			contents: [
				{
					uri: OBJECTIVE_DASHBOARD_URI,
					mimeType: MCP_APP_MIME_TYPE,
					text: OBJECTIVE_DASHBOARD_HTML,
					_meta: viewMeta,
				},
			],
		}),
	);

	server.registerResource(
		"host-probe",
		HOST_PROBE_URI,
		{
			title: "MCP Apps host probe",
			description: "Diagnostic MCP Apps view of probe_mcp_apps_host.",
			mimeType: MCP_APP_MIME_TYPE,
			_meta: viewMeta,
		},
		() => ({
			contents: [
				{
					uri: HOST_PROBE_URI,
					mimeType: MCP_APP_MIME_TYPE,
					text: HOST_PROBE_HTML,
					_meta: viewMeta,
				},
			],
		}),
	);

	return server;
}

const newServer = async () => createMcpServer(await readAppVersion());

/** MCP 2026-07-28 leg: per-request `_meta` envelope, no `initialize`, `server/discover`; JSON responses only. */
const modernHandler = createMcpHandler(newServer, {
	legacy: "reject",
	responseMode: "json",
	onerror: (err) => logger.warn({ err }, "MCP handler error"),
});

/** 2025 stateless leg: a fresh server and transport per request, JSON responses (the SDK's own stateless fallback streams SSE). */
async function handleLegacyRequest(req: Request): Promise<Response> {
	const server = await newServer();
	const transport = new WebStandardStreamableHTTPServerTransport({
		sessionIdGenerator: undefined,
		enableJsonResponse: true,
	});
	try {
		await server.connect(transport);
		return await transport.handleRequest(req);
	} finally {
		await server
			.close()
			.catch((err) => logger.warn({ err }, "MCP server close failed"));
	}
}

/** One `/mcp` endpoint for both protocol eras; GET and DELETE (2025 session operations) classify as legacy and answer 405. */
export async function handleMcpRequest(req: Request): Promise<Response> {
	return (await isLegacyRequest(req))
		? handleLegacyRequest(req)
		: modernHandler.fetch(req);
}
