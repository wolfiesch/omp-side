/**
 * omp-side: fork an OMP conversation into a nearby terminal pane or tab.
 *
 *   /side why would the cache miss here?      auto-place a fork and ask
 *   /side --model @slow -- second opinion?    fork into a different model
 *   /side --bg --pull -- audit the plan       keep focus; first answer comes back
 *   /side --tab -- long tangent               force a new terminal tab
 *   alt+s                                     empty auto-placed fork, focused
 *
 * The extension creates a real child session: full transcript up to the current point,
 * its own session file, and `parentSession` lineage. Parent todos are cleared in the child
 * before launch so a completion reminder cannot drag the tangent back into the parent's work.
 */

import { accessSync, constants, existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { basename, delimiter, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import {
	checked, collectForks, detectTerminal, manageForks, parseManagementCommand,
	resolveOnPath, resolveTern, terminalScope, terminalSource, tokenize,
	SPAWN_ENTRY_TYPE as SPAWN_ENTRY, CLOSED_ENTRY_TYPE,
} from "./side-management";
import type { Runner, TerminalKind } from "./side-management";

const SIDE_CONTEXT_ENTRY = "omp-side.context";
const USER_TODO_EDIT_ENTRY = "user_todo_edit";
const SIDE_OWNERSHIP = `This is an independent session. Inherited plans and todos are background, not assignments.
Follow the user's requests in this session, including explicit requests to take over inherited work.
Preserve concurrent edits in the shared working directory.`;
const SIDE_CONTEXT_SWITCH = `<system-notice cause="fork">
The transcript before this boundary was copied from the parent session.
${SIDE_OWNERSHIP}
</system-notice>`;

// nextTurn messages can land after the user's prompt. Never move the fork boundary here.
const SIDE_REMINDER = `<system-reminder>
${SIDE_OWNERSHIP}
Compaction does not change ownership. Continue this session's work and todos as directed by the latest user request.
</system-reminder>`;
const POLL_MS = 750;
const DISCOVER_LIMIT_MS = 60_000;
const PULL_LIMIT_MS = 30 * 60_000;
const TERMINAL_TIMEOUT_MS = 15_000;

type Direction = "right" | "left" | "up" | "down";
type Placement = "auto" | "split" | "tab";

interface SideRequest {
	focus: boolean;
	placement: Placement;
	pull: boolean;
	/** Set only by an explicit direction flag; automatic placement may choose either axis. */
	direction?: Direction;
	/** Recorded live fork candidates, validated against the current terminal tab before use. */
	sidePanes?: readonly string[];
	ompArgs: string[];
	prompt: string;
}

interface CompletionItem {
	value: string;
	label: string;
	description?: string;
}

interface CompletionModel {
	selector: string;
	label: string;
	description: string;
}

const SIDE_FLAG_COMPLETIONS: readonly CompletionItem[] = [
	{ value: "--bg", label: "--bg", description: "Open without taking focus" },
	{ value: "--focus", label: "--focus", description: "Focus the new side session" },
	{ value: "--tab", label: "--tab", description: "Open in a new terminal tab" },
	{ value: "--split", label: "--split", description: "Force a terminal split" },
	{ value: "--left", label: "--left", description: "Split to the left" },
	{ value: "--right", label: "--right", description: "Split to the right" },
	{ value: "--up", label: "--up", description: "Split above" },
	{ value: "--down", label: "--down", description: "Split below" },
	{ value: "--pull", label: "--pull", description: "Attach the first answer to the parent session" },
	{ value: "--model", label: "--model", description: "Choose the side session model" },
	{ value: "--thinking", label: "--thinking", description: "Choose the reasoning level" },
	{ value: "--", label: "--", description: "Finish options and start the prompt" },
];

const SIDE_COMMAND_COMPLETIONS: readonly CompletionItem[] = [
	{ value: "list", label: "list", description: "List this session's forks and their pane status" },
	{ value: "focus", label: "focus <n>", description: "Focus a numbered fork" },
	{ value: "close", label: "close <n>", description: "Close a fork after confirmation; keep its transcript" },
];

const THINKING_LEVEL_COMPLETIONS: readonly CompletionItem[] = [
	{ value: "off", label: "off", description: "Disable reasoning" },
	{ value: "minimal", label: "minimal", description: "Minimal reasoning" },
	{ value: "low", label: "low", description: "Low reasoning" },
	{ value: "medium", label: "medium", description: "Medium reasoning" },
	{ value: "high", label: "high", description: "High reasoning" },
	{ value: "xhigh", label: "xhigh", description: "Extra-high reasoning" },
	{ value: "max", label: "max", description: "Maximum reasoning" },
	{ value: "auto", label: "auto", description: "Let OMP choose for the model" },
];

/** Flags whose next token is their value rather than the start of the prompt. */
const VALUE_FLAGS: readonly string[] = ["--model", "--thinking"];

function completeValues(
	head: string,
	query: string,
	items: readonly CompletionItem[],
): CompletionItem[] | null {
	const normalized = query.toLowerCase();
	const matches = items
		.filter(item => item.value.toLowerCase().startsWith(normalized))
		.map(item => ({ ...item, value: `${head}${item.value} ` }));
	return matches.length > 0 ? matches : null;
}

function getSideArgumentCompletions(
	argumentPrefix: string,
	models: readonly CompletionModel[],
): CompletionItem[] | null {
	const separator = argumentPrefix.search(/(^|\s)--(\s|$)/);
	if (separator !== -1) return null;

	const tokenMatch = argumentPrefix.match(/^(.*\s)?(\S*)$/);
	if (!tokenMatch) return null;
	const head = tokenMatch[1] ?? "";
	const query = tokenMatch[2] ?? "";
	const priorTokens = head.trim().split(/\s+/).filter(Boolean);
	const previous = priorTokens.at(-1);
	if (priorTokens.length === 0) {
		if (query.startsWith("-")) return completeValues(head, query, SIDE_FLAG_COMPLETIONS);
		const commands = completeValues(head, query, SIDE_COMMAND_COMPLETIONS);
		if (query) return commands;
		return [...(commands ?? []), ...(completeValues(head, query, SIDE_FLAG_COMPLETIONS) ?? [])];
	}
	// parseRequest reads options only when the arguments open with `-`, so a bare first word
	// starts the prompt (or a management command), and a bare word after a non-value flag ends
	// the option region. Suggesting flags there would pop up after every space in the prompt.
	const endsOptions = priorTokens.some(
		(token, index) => !token.startsWith("-") && !VALUE_FLAGS.includes(priorTokens[index - 1] ?? ""),
	);
	if (endsOptions) return null;

	if (previous === "--model") {
		const normalized = query.toLowerCase();
		const matches = models
			.filter(model => {
				const selector = model.selector.toLowerCase();
				const bareId = selector.slice(selector.indexOf("/") + 1);
				return (
					selector.includes(normalized) ||
					bareId.startsWith(normalized) ||
					model.description.toLowerCase().includes(normalized)
				);
			})
			.map(model => ({
				value: `${head}${model.selector} `,
				label: model.label,
				description: model.description,
			}));
		return matches.length > 0 ? matches : null;
	}

	if (previous === "--thinking") {
		return completeValues(head, query, THINKING_LEVEL_COMPLETIONS);
	}

	if (query && !query.startsWith("-")) return null;
	const used = new Set(priorTokens);
	return completeValues(
		head,
		query,
		SIDE_FLAG_COMPLETIONS.filter(item => item.value === "--" || !used.has(item.value)),
	);
}

function buildCompletionModels(ctx: Pick<ExtensionContext, "models">): CompletionModel[] {
	const current = ctx.models.current();
	const models = ctx.models
		.list()
		.map(model => {
			const selector = `${model.provider}/${model.id}`;
			const details = [model.name];
			if (current?.provider === model.provider && current.id === model.id) details.push("current");
			if (model.thinking?.efforts.length) details.push(model.thinking.efforts.join(", "));
			return { selector, label: selector, description: details.join(" · ") };
		})
		.sort((left, right) => left.selector.localeCompare(right.selector));

	const roles: CompletionModel[] = [];
	for (const selector of ["@smol", "@slow"]) {
		const model = ctx.models.resolve(selector);
		if (!model) continue;
		roles.push({
			selector,
			label: selector,
			description: `Role → ${model.provider}/${model.id}`,
		});
	}
	return [...roles, ...models];
}

/** POSIX single-quote escaping; the pane runs the string under `/bin/sh -c`. */
function shQuote(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}


function parseRequest(raw: string): SideRequest {
	const request: SideRequest = {
		focus: true,
		placement: "auto",
		pull: false,
		ompArgs: [],
		prompt: "",
	};
	const text = raw.trim();
	if (!text) return request;

	// `--` separates flags from the prompt. Without it, a leading `-` means the whole
	// argument string is flags (open an empty fork) and anything else is the prompt.
	const separator = text.search(/(^|\s)--(\s|$)/);
	let head = "";
	if (separator === -1) {
		if (text.startsWith("-")) head = text;
		else request.prompt = text;
	} else {
		head = text.slice(0, separator);
		request.prompt = text.slice(separator).replace(/^\s*--/, "").trim();
	}

	for (const token of tokenize(head)) {
		switch (token) {
			case "--bg":
			case "--no-focus":
				request.focus = false;
				break;
			case "--focus":
				request.focus = true;
				break;
			case "--tab":
				request.placement = "tab";
				break;
			case "--split":
				request.placement = "split";
				break;
			case "--pull":
				request.pull = true;
				break;
			case "--right":
			case "--left":
			case "--up":
			case "--down":
				request.direction = token.slice(2) as Direction;
				request.placement = "split";
				break;
			default:
				request.ompArgs.push(token);
		}
	}
	return request;
}

/** The running binary when it is the omp executable, else the first omp on PATH. */
function resolveOmp(): string {
	for (const candidate of [process.argv[0], process.execPath]) {
		if (candidate && basename(candidate).toLowerCase() === "omp") return candidate;
	}
	for (const dir of (process.env.PATH ?? "").split(delimiter)) {
		if (!dir) continue;
		const candidate = join(dir, "omp");
		try {
			accessSync(candidate, constants.X_OK);
			if (statSync(candidate).isFile()) return candidate;
		} catch {
			// keep looking
		}
	}
	return "omp";
}

function resolveProfileFromSessionPath(sessionPath: string): string | undefined {
	const match = /(?:^|[/\\])profiles[/\\]([^/\\]+)[/\\]agent[/\\]/i.exec(sessionPath);
	return match?.[1];
}

function hasProfileArg(ompArgs: readonly string[]): boolean {
	for (let i = 0; i < ompArgs.length; i++) {
		const arg = ompArgs[i];
		if (arg === "--profile" || arg.startsWith("--profile=")) return true;
	}
	return false;
}

function resolveActiveProfile(
	sessionPath: string,
	env: NodeJS.ProcessEnv = process.env,
): string | undefined {
	const fromEnv = env.OMP_PROFILE?.trim() || env.PI_PROFILE?.trim();
	if (fromEnv) return fromEnv;
	return resolveProfileFromSessionPath(sessionPath);
}

function buildChildArgv(
	ompExecutable: string,
	cwd: string,
	childSessionFile: string,
	request: SideRequest,
	parentSessionFile: string,
	env: NodeJS.ProcessEnv = process.env,
): string[] {
	const profile = !hasProfileArg(request.ompArgs)
		? resolveActiveProfile(parentSessionFile, env)
		: undefined;
	return [
		ompExecutable,
		...(profile ? ["--profile", profile] : []),
		"--cwd",
		cwd,
		"--resume",
		childSessionFile,
		...request.ompArgs,
		...(request.prompt ? [request.prompt] : []),
	];
}

type SideSessionManager = Pick<
	ExtensionContext["sessionManager"],
	"appendCustomEntry" | "appendMessage" | "getBranch" | "getSessionFile" | "close"
>;
type ForkFactory = (sourcePath: string, cwd: string, sessionDir?: string) => Promise<SideSessionManager>;

const FORK_PENDING_TOOL_RESULT =
	"This tool call had no recorded result when the side session was forked from its parent. It was not run by the side session, and its outcome is unknown.";

interface PendingToolCall {
	id: string;
	name: string;
}

/**
 * Calls on the copied branch's trailing assistant turn that have no tool result yet.
 *
 * Only the tail turn qualifies: its results are appended directly after it. Earlier
 * unresolved calls sit under later messages, where a result appended at the leaf would be
 * out of order, and OMP already strips those when it builds model context. Results that
 * already exist (a partly finished batch) are never repeated.
 */
function findTailPendingToolCalls(manager: Pick<SideSessionManager, "getBranch">): PendingToolCall[] {
	const branch = manager.getBranch();
	const answered = new Set<string>();
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry.type !== "message") continue;
		const message = entry.message;
		if (message.role === "toolResult") {
			answered.add(message.toolCallId);
			continue;
		}
		if (message.role !== "assistant" || !Array.isArray(message.content)) return [];
		const pending: PendingToolCall[] = [];
		const seen = new Set<string>();
		for (const block of message.content) {
			if (block.type !== "toolCall" || answered.has(block.id) || seen.has(block.id)) continue;
			seen.add(block.id);
			pending.push({ id: block.id, name: block.name });
		}
		return pending;
	}
	return [];
}

/**
 * Pair the copied branch's unresolved tail calls with explicit error results.
 *
 * The parent may still be running those tools, so the child records an unknown outcome
 * rather than a success. Only the child's own freshly created session file is appended to.
 */
function repairForkedToolCalls(manager: Pick<SideSessionManager, "appendMessage" | "getBranch">): number {
	const pending = findTailPendingToolCalls(manager);
	for (const call of pending) {
		manager.appendMessage({
			role: "toolResult",
			toolCallId: call.id,
			toolName: call.name,
			content: [{ type: "text", text: FORK_PENDING_TOOL_RESULT }],
			isError: true,
			timestamp: Date.now(),
		});
	}
	return pending.length;
}

function seedTangentContext(
	manager: Pick<SideSessionManager, "appendCustomEntry" | "appendMessage">,
	parentSessionFile: string,
): void {
	manager.appendCustomEntry(SIDE_CONTEXT_ENTRY, { parentSessionFile });
	manager.appendCustomEntry(USER_TODO_EDIT_ENTRY, { phases: [] });
	manager.appendMessage({
		role: "developer",
		content: [{ type: "text", text: SIDE_CONTEXT_SWITCH }],
		attribution: "agent",
		timestamp: Date.now(),
	});
}

async function prepareSideFork(
	parentSessionFile: string,
	cwd: string,
	forkFrom: ForkFactory,
	sessionDir?: string,
): Promise<string> {
	const manager = await forkFrom(parentSessionFile, cwd, sessionDir);
	try {
		repairForkedToolCalls(manager);
		seedTangentContext(manager, parentSessionFile);
		const childSessionFile = manager.getSessionFile();
		if (!childSessionFile) throw new Error("OMP created a side fork without a session file");
		return childSessionFile;
	} finally {
		await manager.close();
	}
}

function isSideFork(ctx: ExtensionContext): boolean {
	return ctx.sessionManager
		.getBranch()
		.some(
			(entry) =>
				entry.type === "custom" &&
				entry.customType === SIDE_CONTEXT_ENTRY,
		);
}


interface LaunchResult {
	target: string;
	terminal: TerminalKind;
	placement: "split" | "tab" | "window";
}

function createRunner(pi: ExtensionAPI): Runner {
	return (command, args) => pi.exec(command, args, { timeout: TERMINAL_TIMEOUT_MS });
}


function pathWithExecutableDir(path: string | undefined, executable: string): string | undefined {
	if (path === undefined) return undefined;
	const executableDir = dirname(executable);
	if (path.split(delimiter).includes(executableDir)) return path;
	return path ? `${executableDir}${delimiter}${path}` : executableDir;
}

function commandWithRuntimePath(argv: string[], path: string | undefined, executable: string): string[] {
	const childPath = pathWithExecutableDir(path, executable);
	if (childPath === undefined) return argv;
	return ["/usr/bin/env", `PATH=${childPath}`, ...argv];
}


function choosePlacement(requested: Placement, paneCount: number): "split" | "tab" {
	if (requested === "tab") return "tab";
	if (requested === "split") return "split";
	return paneCount > 1 ? "tab" : "split";
}

interface PaneGeometry {
	id: string;
	cols: number;
	rows: number;
	left?: number;
	top?: number;
}

interface PlacementLimits {
	cols: number;
	rows: number;
}

type PlacementPlan = { placement: "tab" } | { placement: "split"; pane: string; direction: Direction };

const DEFAULT_MIN_COLS = 80;
const DEFAULT_MIN_ROWS = 30;

function positiveIntEnv(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
	const raw = env[name]?.trim();
	if (!raw) return fallback;
	const value = Number(raw);
	if (!Number.isInteger(value) || value < 1) {
		throw new Error(`${name} must be a positive whole number of terminal cells, got "${raw}"`);
	}
	return value;
}

function placementLimits(env: NodeJS.ProcessEnv): PlacementLimits {
	return {
		cols: positiveIntEnv(env, "OMP_SIDE_MIN_COLS", DEFAULT_MIN_COLS),
		rows: positiveIntEnv(env, "OMP_SIDE_MIN_ROWS", DEFAULT_MIN_ROWS),
	};
}

/**
 * Cell height over cell width, for terminals that do not report pixel sizes. Common monospace
 * fonts land between 1.8 and 2.2; Tern reports the real value through `tern inspect`.
 */
const DEFAULT_CELL_ASPECT = 2;

/** Height over width of one cell, from a pane's pixel and cell sizes; undefined if unusable. */
function cellAspect(cols: number, rows: number, width: number, height: number): number | undefined {
	const aspect = height / rows / (width / cols);
	return Number.isFinite(aspect) && aspect > 0 ? aspect : undefined;
}

interface SplitOption {
	pane: string;
	direction: Direction;
	/** Both halves meet the minimum size; one cell goes to the divider. */
	fits: boolean;
	/** Shorter on-screen side of the smaller half, in cell widths. */
	shortSide: number;
}

function splitOption(
	pane: PaneGeometry,
	direction: Direction,
	limits: PlacementLimits,
	aspect: number,
): SplitOption {
	const horizontal = direction === "left" || direction === "right";
	const cols = horizontal ? Math.floor((pane.cols - 1) / 2) : pane.cols;
	const rows = horizontal ? pane.rows : Math.floor((pane.rows - 1) / 2);
	return {
		pane: pane.id,
		direction,
		fits: cols >= limits.cols && rows >= limits.rows,
		shortSide: Math.min(cols, rows * aspect),
	};
}

/** Longest short side wins; ties keep the earlier option, so side by side beats stacked. */
function roomiest(options: SplitOption[]): SplitOption | undefined {
	let best: SplitOption | undefined;
	for (const option of options) if (!best || option.shortSide > best.shortSide) best = option;
	return best;
}

/** Panes share an edge with one divider cell between them; corner contact is not adjacent. */
function panesTouch(a: PaneGeometry, b: PaneGeometry): boolean {
	if (a.left === undefined || a.top === undefined || b.left === undefined || b.top === undefined) return false;
	const verticalOverlap = Math.min(a.top + a.rows, b.top + b.rows) > Math.max(a.top, b.top);
	const horizontalOverlap = Math.min(a.left + a.cols, b.left + b.cols) > Math.max(a.left, b.left);
	return (
		(verticalOverlap && (a.left + a.cols + 1 === b.left || b.left + b.cols + 1 === a.left)) ||
		(horizontalOverlap && (a.top + a.rows + 1 === b.top || b.top + b.rows + 1 === a.top))
	);
}

/**
 * Automatic repeat forks stack in their existing group, leaving the parent alone. A full
 * group opens a tab. Otherwise prefer the source, then fitting neighbors (where coordinates
 * exist), then other fitting panes. Explicit placement bypasses grouping.
 */
function planPlacement(
	request: Pick<SideRequest, "placement" | "direction">,
	sourceId: string,
	panes: PaneGeometry[],
	limits: PlacementLimits,
	aspect: number,
	sidePanes: readonly string[] = [],
): PlacementPlan {
	if (request.placement === "tab") return { placement: "tab" };
	if (request.placement === "auto" && !request.direction && sidePanes.length > 0) {
		const group = panes
			.filter(pane => pane.id !== sourceId && sidePanes.includes(pane.id))
			.sort((a, b) => b.cols * b.rows - a.cols * a.rows);
		if (group.length > 0) {
			const stacked = roomiest(group.map(pane => splitOption(pane, "down", limits, aspect)).filter(option => option.fits));
			return stacked
				? { placement: "split", pane: stacked.pane, direction: "down" }
				: { placement: "tab" };
		}
	}
	const directions: Direction[] = request.direction ? [request.direction] : ["right", "down"];
	const options = (pane: PaneGeometry): SplitOption[] =>
		directions.map((direction) => splitOption(pane, direction, limits, aspect));
	const source = panes.find((pane) => pane.id === sourceId);
	const sourceOptions = source ? options(source) : [];
	const others = panes
		.filter(pane => pane.id !== sourceId)
		.sort((a, b) => b.cols * b.rows - a.cols * a.rows);
	const neighboring = source ? others.filter(pane => panesTouch(source, pane)) : [];
	const chosen =
		roomiest(sourceOptions.filter(option => option.fits)) ??
		roomiest(neighboring.flatMap(options).filter(option => option.fits)) ??
		roomiest(others.flatMap(options).filter(option => option.fits));
	if (chosen) return { placement: "split", pane: chosen.pane, direction: chosen.direction };
	if (request.placement === "split") {
		return { placement: "split", pane: sourceId, direction: roomiest(sourceOptions)?.direction ?? directions[0] };
	}
	return { placement: "tab" };
}

function cmuxLayout(tree: string, surface: string | undefined): {
	paneCount: number;
	ownerPane: string | null;
} {
	const panes = new Set<string>();
	let currentPane: string | null = null;
	let ownerPane: string | null = null;
	for (const line of tree.split("\n")) {
		const pane = /\bpane:\d+\b/.exec(line)?.[0];
		if (pane) {
			currentPane = pane;
			panes.add(pane);
		}
		if (surface && line.includes(surface)) ownerPane = currentPane;
	}
	return { paneCount: panes.size, ownerPane };
}

function surfaceRef(output: string): string {
	const ref = /\bsurface:\d+\b/.exec(output)?.[0];
	if (!ref) throw new Error(`unexpected cmux output: ${output}`);
	return ref;
}

async function launchCmux(
	run: Runner,
	env: NodeJS.ProcessEnv,
	request: SideRequest,
	cwd: string,
	argv: string[],
	title: string,
): Promise<LaunchResult> {
	const workspace = env.CMUX_WORKSPACE_ID;
	if (!workspace) throw new Error("CMUX_WORKSPACE_ID is missing");
	const sourceSurface = env.CMUX_SURFACE_ID;
	const tree = await checked(run, "cmux", [
		"--id-format",
		"both",
		"tree",
		"--workspace",
		workspace,
	]);
	const layout = cmuxLayout(tree, sourceSurface);
	let identity: {
		focused?: { pane_ref?: string; window_ref?: string };
	} | null = null;
	if (!layout.ownerPane || !request.focus) {
		identity = JSON.parse(await checked(run, "cmux", ["identify", "--no-caller"]));
	}
	const ownerPane = layout.ownerPane ?? identity?.focused?.pane_ref ?? null;
	const restore =
		!request.focus && identity?.focused?.pane_ref && identity.focused.window_ref
			? { pane: identity.focused.pane_ref, window: identity.focused.window_ref }
			: null;
	const placement = choosePlacement(request.placement, layout.paneCount);
	const command = ["exec", ...argv.map(shQuote)].join(" ");

	let target: string;
	if (placement === "tab") {
		if (!ownerPane) throw new Error("could not resolve the cmux pane containing this session");
		target = surfaceRef(
			await checked(run, "cmux", [
				"new-surface",
				"--type",
				"terminal",
				"--pane",
				ownerPane,
				"--workspace",
				workspace,
				"--focus",
				String(request.focus),
			]),
		);
	} else {
		target = surfaceRef(
			await checked(run, "cmux", [
				"new-split",
				request.direction ?? "right",
				"--workspace",
				workspace,
				...(sourceSurface ? ["--surface", sourceSurface] : []),
				"--focus",
				String(request.focus),
			]),
		);
	}
	await Promise.all([
		checked(run, "cmux", ["rename-tab", "--surface", target, title]),
		checked(run, "cmux", ["respawn-pane", "--surface", target, "--command", command]),
	]);
	if (restore) {
		try {
			await checked(run, "cmux", [
				"focus-pane",
				"--pane",
				restore.pane,
				"--window",
				restore.window,
			]);
		} catch {
			// The source may have closed while the fork was starting.
		}
	}
	return { target, terminal: "cmux", placement };
}

function isObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object";
}

async function launchHerdr(
	run: Runner,
	env: NodeJS.ProcessEnv,
	request: SideRequest,
	cwd: string,
	argv: string[],
	title: string,
): Promise<LaunchResult> {
	let source = env.HERDR_PANE_ID;
	if (!source || !env.HERDR_SOCKET_PATH) throw new Error("Herdr pane or socket identity is missing");
	const response: unknown = JSON.parse(await checked(run, "herdr", ["pane", "layout", "--pane", source]));
	const result = isObject(response) && isObject(response.result) ? response.result : undefined;
	const layout = result && isObject(result.layout) ? result.layout : undefined;
	if (!layout || typeof layout.workspace_id !== "string" || !Array.isArray(layout.panes)) {
		throw new Error("unexpected herdr pane layout");
	}
	const panes: PaneGeometry[] = layout.panes.map((pane: unknown) => {
		if (!isObject(pane) || typeof pane.pane_id !== "string" || !isObject(pane.rect) ||
			typeof pane.rect.width !== "number" || typeof pane.rect.height !== "number" ||
			typeof pane.rect.x !== "number" || typeof pane.rect.y !== "number") {
			throw new Error("unexpected herdr pane geometry");
		}
		return { id: pane.pane_id, cols: pane.rect.width, rows: pane.rect.height, left: pane.rect.x, top: pane.rect.y };
	});
	if (!panes.some(pane => pane.id === source)) {
		const current: unknown = JSON.parse(await checked(run, "herdr", ["pane", "current", "--current"]));
		const currentResult = isObject(current) && isObject(current.result) ? current.result : undefined;
		const currentPane = currentResult && isObject(currentResult.pane) ? currentResult.pane : undefined;
		if (!currentPane || typeof currentPane.pane_id !== "string" || !panes.some(pane => pane.id === currentPane.pane_id)) {
			throw new Error("Herdr current pane is not in its layout");
		}
		source = currentPane.pane_id;
	}
	const plan = planPlacement(request, source, panes, placementLimits(env), DEFAULT_CELL_ASPECT, request.sidePanes);
	const focus = request.focus ? "--focus" : "--no-focus";
	const created: unknown = plan.placement === "tab"
		? JSON.parse(await checked(run, "herdr", ["tab", "create", "--workspace", layout.workspace_id, "--cwd", cwd, "--label", title, "--env", "OMPCODE=", focus]))
		: JSON.parse(await checked(run, "herdr", [
			"pane", "split", plan.pane, "--direction",
			plan.direction === "left" || plan.direction === "right" ? "right" : "down",
			"--cwd", cwd, "--env", "OMPCODE=", focus,
		]));
	const createdResult = isObject(created) && isObject(created.result) ? created.result : undefined;
	const pane = createdResult && (plan.placement === "tab" ? createdResult.root_pane : createdResult.pane);
	const target = isObject(pane) ? pane.pane_id : undefined;
	if (typeof target !== "string" || !target) throw new Error("unexpected herdr create response");
	if (plan.placement === "split" && (plan.direction === "left" || plan.direction === "up")) {
		await checked(run, "herdr", ["pane", "swap", "--source-pane", plan.pane, "--target-pane", target]);
	}
	// Herdr sends through a canonical-mode terminal; long paths or prompts can exceed its line limit.
	const dir = mkdtempSync(join(tmpdir(), "omp-side-"));
	const script = join(dir, "start");
	try {
		writeFileSync(script, `#!/bin/sh\nrm -f -- "$0"\nrmdir -- ${shQuote(dir)}\nexec ${argv.map(shQuote).join(" ")}\n`, { mode: 0o700 });
		await checked(run, "herdr", ["pane", "run", target, shQuote(script)]);
	} catch (error) {
		rmSync(dir, { recursive: true, force: true });
		throw error;
	}
	return { target, terminal: "herdr", placement: plan.placement };
}

async function launchTmux(
	run: Runner,
	env: NodeJS.ProcessEnv,
	request: SideRequest,
	cwd: string,
	argv: string[],
	title: string,
): Promise<LaunchResult> {
	const listing = await checked(run, "tmux", [
		"list-panes",
		...(env.TMUX_PANE ? ["-t", env.TMUX_PANE] : []),
		"-F",
		"#{pane_id} #{pane_width} #{pane_height} #{pane_active} #{pane_left} #{pane_top} #{pane_dead}",
	]);
	let sourcePane = env.TMUX_PANE;
	const panes: PaneGeometry[] = [];
	for (const line of listing.split("\n")) {
		const [id, cols, rows, active, left, top, dead] = line.trim().split(/\s+/);
		if (!id || dead === "1") continue;
		const geometry = {
			id, cols: Number(cols), rows: Number(rows),
			left: left === undefined ? undefined : Number(left),
			top: top === undefined ? undefined : Number(top),
		};
		if (!Number.isFinite(geometry.cols) || !Number.isFinite(geometry.rows)) {
			throw new Error(`unexpected tmux list-panes line: ${line}`);
		}
		panes.push(geometry);
		if (!sourcePane && active === "1") sourcePane = id;
	}
	if (!sourcePane) throw new Error("tmux list-panes returned no active pane");
	const plan = planPlacement(request, sourcePane, panes, placementLimits(env), DEFAULT_CELL_ASPECT, request.sidePanes);
	const command = argv.map(shQuote).join(" ");
	const args =
		plan.placement === "tab"
			? [
					"new-window",
					"-P",
					"-F",
					"#{pane_id}",
					"-c",
					cwd,
					"-n",
					title,
					...(!request.focus ? ["-d"] : []),
					command,
				]
			: [
					"split-window",
					"-P",
					"-F",
					"#{pane_id}",
					"-c",
					cwd,
					"-t",
					plan.pane,
					...(plan.direction === "left" || plan.direction === "right" ? ["-h"] : []),
					...(plan.direction === "left" || plan.direction === "up" ? ["-b"] : []),
					...(!request.focus ? ["-d"] : []),
					command,
				];
	const target = await checked(run, "tmux", args);
	return { target, terminal: "tmux", placement: plan.placement };
}

interface TernBlock {
	id: number;
	cols?: number;
	rows?: number;
	live?: boolean;
	exited?: unknown;
	/** Set on picture-in-picture panes, which float over the tiled layout. */
	pip?: unknown;
}

interface TernTab {
	blocks?: TernBlock[];
}

interface TernSession {
	id: number;
	tabs?: TernTab[];
}

/** A pane as a window draws it; `width` and `height` are its pixel size. */
interface TernPane {
	pane: number;
	cols: number;
	rows: number;
	width: number;
	height: number;
}


function ternBlockId(output: string): number {
	const parsed: unknown = JSON.parse(output);
	const block = parsed && typeof parsed === "object" && "block" in parsed ? parsed.block : undefined;
	if (typeof block !== "number") throw new Error(`unexpected tern output: ${output}`);
	return block;
}

/**
 * Tern's CLI leaves focus where it is for both `split` and `new tab`, so `--bg` needs no
 * restore step and a focused fork is one explicit `tern focus`. `split` only goes right or
 * down; left and up are a right/down split followed by `move`. Picture-in-picture panes float
 * over the layout, so they are neither split candidates nor counted against it. The source
 * pane's pixel size gives the real cell shape for comparing split directions.
 */
async function launchTern(
	run: Runner,
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform,
	request: SideRequest,
	cwd: string,
	argv: string[],
	title: string,
): Promise<LaunchResult> {
	const sourcePane = Number.parseInt(env.TERN_PANE ?? "", 10);
	if (!Number.isFinite(sourcePane)) throw new Error("TERN_PANE is invalid");
	const tern = resolveTern(env, platform);
	const tree = JSON.parse(await checked(run, tern, ["inspect", "--json"])) as {
		sessions?: TernSession[];
		panes?: TernPane[];
	};
	let session: TernSession | undefined;
	let tab: TernTab | undefined;
	for (const candidate of tree.sessions ?? []) {
		tab = candidate.tabs?.find((t) => t.blocks?.some((block) => block.id === sourcePane));
		if (tab) {
			session = candidate;
			break;
		}
	}
	if (!session || !tab) throw new Error(`Tern block ${sourcePane} was not returned by tern inspect`);
	const tiled: PaneGeometry[] = (tab.blocks ?? [])
		.filter((block) =>
			block.pip == null && block.live !== false && block.exited == null &&
			typeof block.cols === "number" && typeof block.rows === "number",
		)
		.map((block) => ({ id: String(block.id), cols: block.cols as number, rows: block.rows as number }));
	const pixels = tree.panes?.find((pane) => pane.pane === sourcePane);
	const aspect =
		(pixels && cellAspect(pixels.cols, pixels.rows, pixels.width, pixels.height)) ?? DEFAULT_CELL_ASPECT;
	const plan = planPlacement(
		request, String(sourcePane), tiled, placementLimits(env), aspect,
		request.sidePanes?.map(target => target.replace(/^block:/, "")),
	);
	const launch = ["--json", "--cwd", cwd, "--", ...argv];
	let target: number;
	if (plan.placement === "tab") {
		target = ternBlockId(await checked(run, tern, ["new", "tab", String(session.id), ...launch]));
		await checked(run, tern, ["rename", String(target), title]);
	} else {
		const horizontal = plan.direction === "left" || plan.direction === "right";
		target = ternBlockId(await checked(run, tern, ["split", plan.pane, horizontal ? "right" : "down", ...launch]));
		if (plan.direction === "left" || plan.direction === "up") {
			await checked(run, tern, ["move", String(target), plan.direction === "left" ? "left-of" : "above", plan.pane]);
		}
	}
	if (request.focus) await checked(run, tern, ["focus", String(target)]);
	return { target: `block:${target}`, terminal: "tern", placement: plan.placement };
}

interface WezPane {
	pane_id: number;
	tab_id: number;
	size?: { cols: number; rows: number };
}

async function launchWezTerm(
	run: Runner,
	env: NodeJS.ProcessEnv,
	request: SideRequest,
	cwd: string,
	argv: string[],
): Promise<LaunchResult> {
	const sourcePane = Number.parseInt(env.WEZTERM_PANE ?? "", 10);
	if (!Number.isFinite(sourcePane)) throw new Error("WEZTERM_PANE is invalid");
	const panes = JSON.parse(await checked(run, "wezterm", ["cli", "list", "--format", "json"])) as WezPane[];
	const source = panes.find((pane) => pane.pane_id === sourcePane);
	if (!source) throw new Error(`WezTerm pane ${sourcePane} was not returned by wezterm cli list`);
	const tabPanes: PaneGeometry[] = panes
		.filter((pane) => pane.tab_id === source.tab_id && pane.size)
		.map((pane) => ({ id: String(pane.pane_id), cols: pane.size?.cols ?? 0, rows: pane.size?.rows ?? 0 }));
	const plan = planPlacement(request, String(sourcePane), tabPanes, placementLimits(env), DEFAULT_CELL_ASPECT, request.sidePanes);
	const args =
		plan.placement === "tab"
			? ["cli", "spawn", "--pane-id", String(sourcePane), "--cwd", cwd, "--", ...argv]
			: ["cli", "split-pane", `--${plan.direction}`, "--pane-id", plan.pane, "--cwd", cwd, "--", ...argv];
	const target = await checked(run, "wezterm", args);
	if (!request.focus) {
		try {
			await checked(run, "wezterm", ["cli", "activate-pane", "--pane-id", String(sourcePane)]);
		} catch {
			// The source may have closed while the fork was starting.
		}
	}
	return { target, terminal: "wezterm", placement: plan.placement };
}

interface KittyWindow {
	id: number;
}

interface KittyTab {
	windows?: KittyWindow[];
}

interface KittyOsWindow {
	tabs?: KittyTab[];
}

async function launchKitty(
	run: Runner,
	env: NodeJS.ProcessEnv,
	request: SideRequest,
	cwd: string,
	argv: string[],
	title: string,
): Promise<LaunchResult> {
	const sourceWindow = Number.parseInt(env.KITTY_WINDOW_ID ?? "", 10);
	if (!Number.isFinite(sourceWindow)) throw new Error("KITTY_WINDOW_ID is invalid");
	const executable = resolveOnPath(["kitten", "kitty"], env.PATH);
	const osWindows = JSON.parse(await checked(run, executable, ["@", "ls"])) as KittyOsWindow[];
	const sourceTab = osWindows
		.flatMap((osWindow) => osWindow.tabs ?? [])
		.find((tab) => tab.windows?.some((window) => window.id === sourceWindow));
	if (!sourceTab) throw new Error(`Kitty window ${sourceWindow} was not returned by kitten @ ls`);
	const placement = choosePlacement(request.placement, sourceTab.windows?.length ?? 1);
	const args = [
		"@",
		"launch",
		"--match",
		`id:${sourceWindow}`,
		"--type",
		placement === "tab" ? "tab" : "window",
		"--cwd",
		cwd,
		...(placement === "tab" ? ["--tab-title", title] : ["--title", title]),
		...(!request.focus ? ["--keep-focus"] : []),
		...(placement === "split"
			? ["--location", request.direction === "up" || request.direction === "down" ? "hsplit" : "vsplit"]
			: []),
		...argv,
	];
	const target = await checked(run, executable, args);
	return { target: target || `kitty:${sourceWindow}`, terminal: "kitty", placement };
}

async function launchGhostty(
	run: Runner,
	platform: NodeJS.Platform,
	cwd: string,
	argv: string[],
): Promise<LaunchResult> {
	if (platform === "darwin") {
		await checked(run, "/usr/bin/open", [
			"-na",
			"Ghostty.app",
			"--args",
			`--working-directory=${cwd}`,
			"-e",
			...argv,
		]);
	} else {
		await checked(run, "ghostty", [`--working-directory=${cwd}`, "-e", ...argv]);
	}
	return { target: "Ghostty window", terminal: "ghostty", placement: "window" };
}

async function launchInTerminal(
	run: Runner,
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform,
	request: SideRequest,
	cwd: string,
	argv: string[],
	title: string,
): Promise<LaunchResult> {
	const command = commandWithRuntimePath(argv, env.PATH, process.execPath);
	switch (detectTerminal(env)) {
		case "herdr":
			return launchHerdr(run, env, request, cwd, command, title);
		case "cmux":
			return launchCmux(run, env, request, cwd, command, title);
		case "tmux":
			return launchTmux(run, env, request, cwd, command, title);
		case "tern":
			return launchTern(run, env, platform, request, cwd, command, title);
		case "wezterm":
			return launchWezTerm(run, env, request, cwd, command);
		case "kitty":
			return launchKitty(run, env, request, cwd, command, title);
		case "ghostty":
			return launchGhostty(run, platform, cwd, command);
		default:
			throw new Error(
				"unsupported terminal: use Herdr, cmux, tmux, Tern, WezTerm, Kitty, or Ghostty (direct Ghostty opens a new window)",
			);
	}
}

function paneTitle(prompt: string): string {
	const flat = prompt.replace(/\s+/g, " ").trim();
	if (!flat) return "⑂ side";
	return `⑂ ${flat.length <= 40 ? flat : `${flat.slice(0, 39)}…`}`;
}

function assistantText(line: string): string | null {
	let entry: unknown;
	try {
		entry = JSON.parse(line);
	} catch {
		return null;
	}
	if (!entry || typeof entry !== "object") return null;
	const record = entry as { type?: unknown; message?: { role?: unknown; content?: unknown } };
	if (record.type !== "message" || record.message?.role !== "assistant") return null;
	const content = record.message.content;
	if (typeof content === "string") return content.trim() || null;
	if (!Array.isArray(content)) return null;
	const text = content
		.filter((part): part is { type: string; text: string } => {
			const candidate = part as { type?: unknown; text?: unknown };
			return candidate?.type === "text" && typeof candidate.text === "string";
		})
		.map((part) => part.text)
		.join("\n")
		.trim();
	return text || null;
}

/**
 * Watch for the fork this spawn created and hand its first answer back as hidden
 * next-turn context. One-shot: the watcher stops after the first delivery.
 */
function watchFork(pi: ExtensionAPI, ctx: ExtensionContext, parentFile: string): void {
	const parentId = ctx.sessionManager.getSessionId();
	const dir = dirname(parentFile);
	const startedAt = Date.now();
	// Session files are never renamed, so "a name that did not exist when we spawned"
	// identifies our fork exactly. mtime cannot: a sibling fork shutting down rewrites its own.
	let known: Set<string>;
	try {
		known = new Set(readdirSync(dir));
	} catch {
		return;
	}
	let forkFile: string | null = null;
	let offset = 0;
	let busy = false;

	const timer = ctx.setInterval(() => {
		if (busy) return;
		busy = true;
		void (async () => {
			try {
				if (!forkFile) {
					if (Date.now() - startedAt > DISCOVER_LIMIT_MS) {
						ctx.clearTimer(timer);
						return;
					}
					forkFile = await findFork(dir, known, parentId);
					if (!forkFile) return;
					offset = await lastNewlineOffset(forkFile);
					return;
				}
				if (Date.now() - startedAt > PULL_LIMIT_MS) {
					ctx.clearTimer(timer);
					return;
				}
				const { text, next } = await readNewAssistantText(forkFile, offset);
				offset = next;
				if (!text) return;
				ctx.clearTimer(timer);
				pi.sendMessage(`Side session ${basename(forkFile)} answered:\n\n${text}`, {
					deliverAs: "nextTurn",
				});
				ctx.ui.notify("side session reported back (attached to your next message)", "info");
			} catch (error) {
				ctx.clearTimer(timer);
				ctx.ui.notify(
					`/side --pull stopped watching: ${error instanceof Error ? error.message : String(error)}`,
					"warning",
				);
			} finally {
				busy = false;
			}
		})();
	}, POLL_MS);
}

async function findFork(dir: string, known: Set<string>, parentId: string): Promise<string | null> {
	let names: string[];
	try {
		names = await readdir(dir);
	} catch {
		return null;
	}
	for (const name of names) {
		if (!name.endsWith(".jsonl") || known.has(name)) continue;
		const candidate = join(dir, name);
		if (!(await isForkOf(candidate, parentId))) {
			// Someone else's new session: never look at it again.
			known.add(name);
			continue;
		}
		return candidate;
	}
	return null;
}

async function isForkOf(file: string, parentId: string): Promise<boolean> {
	let handle: FileHandle | null = null;
	try {
		handle = await open(file, "r");
		const buffer = Buffer.alloc(4096);
		const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
		return buffer.subarray(0, bytesRead).toString("utf8").includes(`"parentSession":"${parentId}"`);
	} catch {
		return false;
	} finally {
		await handle?.close();
	}
}

/** Byte offset just past the final complete line, so partial writes are never consumed. */
async function lastNewlineOffset(file: string): Promise<number> {
	const size = (await stat(file)).size;
	if (size === 0) return 0;
	const window = Math.min(size, 65_536);
	let handle: FileHandle | null = null;
	try {
		handle = await open(file, "r");
		const buffer = Buffer.alloc(window);
		const { bytesRead } = await handle.read(buffer, 0, window, size - window);
		const index = buffer.subarray(0, bytesRead).lastIndexOf(0x0a);
		return index === -1 ? 0 : size - bytesRead + index + 1;
	} catch {
		return size;
	} finally {
		await handle?.close();
	}
}

async function readNewAssistantText(
	file: string,
	offset: number,
): Promise<{ text: string | null; next: number }> {
	let size: number;
	try {
		size = (await stat(file)).size;
	} catch {
		return { text: null, next: offset };
	}
	if (size <= offset) return { text: null, next: offset };
	let handle: FileHandle | null = null;
	try {
		handle = await open(file, "r");
		const length = size - offset;
		const buffer = Buffer.alloc(length);
		const { bytesRead } = await handle.read(buffer, 0, length, offset);
		const chunk = buffer.subarray(0, bytesRead).toString("utf8");
		const lastBreak = chunk.lastIndexOf("\n");
		if (lastBreak === -1) return { text: null, next: offset };
		const complete = chunk.slice(0, lastBreak);
		const consumed = offset + Buffer.byteLength(complete, "utf8") + 1;
		for (const line of complete.split("\n")) {
			const text = assistantText(line);
			if (text) return { text, next: consumed };
		}
		return { text: null, next: consumed };
	} catch {
		return { text: null, next: offset };
	} finally {
		await handle?.close();
	}
}

async function openSide(pi: ExtensionAPI, ctx: ExtensionCommandContext, request: SideRequest): Promise<void> {
	const sessionFile = ctx.sessionManager.getSessionFile();
	if (!sessionFile) {
		ctx.ui.notify("/side needs a persisted session (this one runs with --no-session).", "error");
		return;
	}
	// A session with no durable entries yet has a path but no file; the fork factory would
	// otherwise fail after the terminal placement has already started.
	if (!existsSync(sessionFile)) {
		ctx.ui.notify("/side has nothing to fork yet — this session has not written any entries.", "error");
		return;
	}
	const cwd = ctx.sessionManager.getCwd();
	const managerClass = ctx.sessionManager.constructor as unknown as { forkFrom?: ForkFactory };
	if (typeof managerClass.forkFrom !== "function") {
		throw new Error("this OMP build does not expose session forking to extensions");
	}
	const terminal = detectTerminal(process.env);
	if (!terminal) throw new Error("unsupported terminal for /side");
	const scope = terminalScope(terminal, process.env);
	const source = terminalSource(terminal, process.env);
	const forks = collectForks(ctx.sessionManager.getEntries(), sessionFile);
	const sidePanes = forks
		.filter(fork =>
			!fork.closed && fork.data.automatic === true && fork.data.placement === "split" &&
			fork.data.terminal === terminal && fork.data.scope === scope &&
			source !== undefined && fork.data.source === source,
		)
		.map(fork => fork.data.target);
	const childSessionFile = await prepareSideFork(
		sessionFile,
		cwd,
		(sourcePath, childCwd, sessionDir) => managerClass.forkFrom!(sourcePath, childCwd, sessionDir),
	);
	const argv = buildChildArgv(
		resolveOmp(),
		cwd,
		childSessionFile,
		request,
		sessionFile,
		process.env,
	);
	const launched = await launchInTerminal(
		createRunner(pi),
		process.env,
		process.platform,
		{ ...request, sidePanes },
		cwd,
		argv,
		paneTitle(request.prompt),
	);

	pi.appendEntry(SPAWN_ENTRY, {
		parentSessionFile: sessionFile,
		childSessionFile,
		scope,
		source,
		automatic: request.placement === "auto" && !request.direction,
		target: launched.target,
		terminal: launched.terminal,
		placement: launched.placement,
		prompt: request.prompt,
		ompArgs: request.ompArgs,
		pull: request.pull,
		at: new Date().toISOString(),
	});
	ctx.ui.notify(
		`side session #${forks.length + 1} forked into ${launched.terminal} ${launched.placement} ${launched.target}${
			request.pull ? " — its first answer will come back to me" : ""
		}`,
		"info",
	);
	if (request.pull) watchFork(pi, ctx, sessionFile);
}

function remindSideOwnership(pi: ExtensionAPI, ctx: ExtensionContext): void {
	if (!isSideFork(ctx)) return;
	pi.sendMessage(
		{
			customType: "omp-side.reminder",
			content: SIDE_REMINDER,
			display: false,
			attribution: "agent",
		},
		{ deliverAs: "nextTurn" },
	);
}

export default function ompSide(pi: ExtensionAPI) {
	let completionModels: CompletionModel[] = [];
	pi.on("session_start", (_event, ctx) => {
		completionModels = buildCompletionModels(ctx);
	});
	pi.on("auto_compaction_end", async (event, ctx) => {
		if (event.result && !event.aborted) remindSideOwnership(pi, ctx);
	});
	pi.registerCommand("side", {
		description: "Fork nearby, or manage forks with /side list, /side focus <n>, /side close <n>",
		getArgumentCompletions: argumentPrefix => getSideArgumentCompletions(argumentPrefix, completionModels),
		handler: async (args, ctx) => {
			try {
				const command = parseManagementCommand(args);
				if (command) {
					const sessionFile = ctx.sessionManager.getSessionFile();
					if (!sessionFile) throw new Error("/side management needs a persisted session");
					await manageForks(command, collectForks(ctx.sessionManager.getEntries(), sessionFile), {
						run: createRunner(pi),
						env: process.env,
						platform: process.platform,
						confirm: (title, message) => ctx.ui.confirm(title, message),
						notify: (message, level) => ctx.ui.notify(message, level),
						recordClose: spawnEntryId => pi.appendEntry(CLOSED_ENTRY_TYPE, { parentSessionFile: sessionFile, spawnEntryId }),
					});
				} else {
					await openSide(pi, ctx, parseRequest(args));
				}
			} catch (error) {
				ctx.ui.notify(`/side failed: ${error instanceof Error ? error.message : String(error)}`, "error");
			}
		},
	});

	pi.registerShortcut("alt+s", {
		description: "Fork this session beside you",
		handler: async (ctx) => {
			try {
				await openSide(pi, ctx as ExtensionCommandContext, {
					focus: true,
					placement: "auto",
					pull: false,
					ompArgs: [],
					prompt: "",
				});
			} catch (error) {
				ctx.ui.notify(`/side failed: ${error instanceof Error ? error.message : String(error)}`, "error");
			}
		},
	});
}

export const __testing = {
	prepareSideFork,
	seedTangentContext,
	isSideFork,
	SIDE_CONTEXT_ENTRY,
	USER_TODO_EDIT_ENTRY,
	SIDE_CONTEXT_SWITCH,
	choosePlacement,
	planPlacement,
	placementLimits,
	cmuxLayout,
	pathWithExecutableDir,
	commandWithRuntimePath,
	detectTerminal,
	launchInTerminal,
	parseRequest,
	buildCompletionModels,
	getSideArgumentCompletions,
	shQuote,
	resolveProfileFromSessionPath,
	hasProfileArg,
	resolveActiveProfile,
	buildChildArgv,
};
