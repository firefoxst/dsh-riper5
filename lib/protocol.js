/**
 * Protocol constants and pure helpers for dsh-riper5.
 *
 * Everything here is free of DSH imports so the protocol can be unit-tested
 * and reasoned about on its own: mode tokens, plan validation, the contract
 * normalizer, the effective-directory resolver, and the approval/switch text
 * matchers. The plugin never appends a custom session event type: see
 * `state.js` for the storage-domain record that replaced them.
 *
 * @module dsh-riper5/protocol
 */

import { createHash } from "node:crypto";
import { isAbsolute, normalize, resolve, sep } from "node:path";

/** The four working modes plus the terminal REVIEW mode, in order. */
export const WORK_MODES = ["RESEARCH", "INNOVATE", "PLAN", "EXECUTE", "REVIEW"];
/** Every selectable mode token, including the disengaged mode. */
export const MODES = [...WORK_MODES, "OFF"];

/** File-mutating tools that are gated by mode and, in EXECUTE, by contract. */
export const WRITE_TOOLS = new Set(["write", "edit", "apply_patch", "str_replace_editor"]);
/** Durable shared-state mutation tools: allowed only in EXECUTE. */
export const SCHEDULE_TOOLS = new Set(["schedule_create", "schedule_edit", "team_task_create", "team_task_update"]);
/** Office tools that write the Office kit's private output store; allowed only in EXECUTE. */
export const OFFICE_WRITE_TOOLS = new Set(["office_convert", "office_recalculate"]);
/** Command tools whose write side effects are constrained by the sandbox. */
export const SHELL_TOOLS = new Set(["bash", "pwsh", "powershell", "shell"]);
/** Terminal tools that only read state; allowed in read-only modes. */
export const TERMINAL_READ_TOOLS = new Set(["terminal_list", "terminal_read"]);
/** Plugin-manager actions that only inspect the profile. */
export const PLUGIN_MANAGER_READ_ACTIONS = new Set(["list_plugins", "list_bundles", "list_version_exemptions"]);

/** The only conclusion accepted when a review reports no blocker. */
export const CONCLUSION_MATCH = "实施与规划完全匹配";
/** The conclusion required when blockers exist. */
export const CONCLUSION_DEVIATION = "实施偏离规划";
/** Accepted finding severities, least to most severe. */
export const SEVERITIES = ["info", "warning", "blocker"];

/** Alias table for `/mode <token>`, text triggers, and approval commands. */
const ALIASES = new Map([
	["research", "RESEARCH"],
	["研究", "RESEARCH"],
	["innovate", "INNOVATE"],
	["创新", "INNOVATE"],
	["plan", "PLAN"],
	["规划", "PLAN"],
	["planning", "PLAN"],
	["execute", "EXECUTE"],
	["执行", "EXECUTE"],
	["review", "REVIEW"],
	["评审", "REVIEW"],
	["审查", "REVIEW"],
	["off", "OFF"],
	["关闭", "OFF"],
	["关", "OFF"],
	["退出", "OFF"]
]);

/** Mode names accepted inside Chinese trigger sentences. */
const MODE_NAME_PATTERN = "研究|创新|规划|执行|审查|评审|关闭";
/** Verbs that turn a mode name into a switch request rather than a topic mention. */
const MODE_VERBS = ["切换到", "切换至", "切到", "转到", "进入", "改用"];

/** Approval commands. Bare `同意/可以/批准` are deliberately NOT accepted. */
const APPROVAL_COMMANDS = new Set(["进入执行模式", "执行模式", "批准执行", "按规划执行", "批准并执行"]);
/** Explicit override for a plan whose review recorded blockers. */
export const APPROVAL_OVERRIDE = "忽略阻断并执行";

/** Conditional / temporal wording that must not trigger an immediate switch or approval. */
const CONDITIONAL_MARKERS = ["等", "待", "如果", "假如", "若", "除非", "之后", "以后", "完成后", "通过后", "通过再", "结束后", "暂时", "先不", "明天", "稍后", "晚点", "回头"];
/** Negation wording checked in the ten characters before a trigger. */
const NEGATION_MARKERS = ["不", "别", "没", "无需", "暂不", "先不", "不要", "不用", "并不"];

/**
 * Remove fenced code blocks, inline code and blockquote lines so examples never
 * trigger actions. Newlines are preserved.
 *
 * @param {unknown} text - Raw message text.
 * @returns {string}
 */
function stripCode(text) {
	const lines = String(text ?? "").split(/\r?\n/u);
	const out = [];
	let fence = null;
	for (const line of lines) {
		const marker = /^\s*(`{3,}|~{3,})/u.exec(line);
		if (marker !== null) {
			const run = marker[1];
			if (fence === null) fence = { char: run[0], length: run.length };
			else if (run[0] === fence.char && run.length >= fence.length) fence = null;
			out.push("");
			continue;
		}
		if (fence !== null || /^\s*>/u.test(line)) {
			out.push("");
			continue;
		}
		out.push(line.replace(/`[^`]*`/gu, " "));
	}
	return out.join("\n");
}

/**
 * Remove paired quotation spans so a quoted example is never mistaken for a
 * command. Chinese quotation marks are matched by any orientation because a
 * hand-typed quote may be reversed (`”…“`); the body excludes quote characters
 * so each pair is removed independently.
 *
 * @param {unknown} text - Raw message text.
 * @returns {string} Text with quoted spans replaced by spaces.
 */
function stripQuoted(text) {
	return String(text ?? "")
		.replace(/[\u201C\u201D][^\u201C\u201D\n]*[\u201C\u201D]/gu, " ")
		.replace(/[\u300E\u300F][^\u300E\u300F\n]*[\u300E\u300F]/gu, " ")
		.replace(/[\u300C\u300D][^\u300C\u300D\n]*[\u300C\u300D]/gu, " ")
		.replace(/"[^"\n]*"/gu, " ");
}

/** @param {unknown} text @returns {string} Trimmed text without trailing punctuation. */
function cleanIntentText(text) {
	return String(stripQuoted(stripCode(String(text ?? "")))).trim().replace(/[。．.!！?？]+$/u, "").trim();
}

/** @param {string} value @returns {string[]} Non-empty clauses split on sentence punctuation. */
function splitClauses(value) {
	return value
		.split(/[，,。；;！!？?\n]/u)
		.map((clause) => clause.trim())
		.filter((clause) => clause !== "");
}

/** @param {string} clause @returns {string} Clause with a leading conjunction removed. */
function stripLeadConjunction(clause) {
	return clause.replace(/^(?:然后|随后|最后|接着|再|就|那|请|先)\s*/u, "").trim();
}

/**
 * Resolve one mode token (English or Chinese alias) to a canonical mode.
 *
 * @param {string} raw - User-typed token, with or without slashes/case.
 * @returns {string | null} Canonical mode, or null when unknown.
 */
export function resolveModeToken(raw) {
	const token = String(raw ?? "").trim().toLowerCase().replace(/^\/+/, "");
	if (token === "") return null;
	return ALIASES.get(token) ?? null;
}

/**
 * Whether a message is an explicit approval command. Approval is stricter than
 * an ordinary mode switch: it must be the whole message or the first/last
 * clause, it must not be conditional, and a negation before the approval
 * clause vetoes it (a restriction after it does not).
 *
 * @param {unknown} text - User message text.
 * @returns {boolean}
 */
export function isApprovalCommand(text) {
	const value = cleanIntentText(text);
	if (value === "" || hasConditional(value)) return false;
	if (APPROVAL_COMMANDS.has(value)) return true;
	const clauses = splitClauses(value);
	if (clauses.length === 0) return false;
	const first = stripLeadConjunction(clauses[0]);
	const last = stripLeadConjunction(clauses[clauses.length - 1]);
	const index = APPROVAL_COMMANDS.has(last) ? clauses.length - 1 : APPROVAL_COMMANDS.has(first) ? 0 : -1;
	if (index === -1) return false;
	const prefix = clauses.slice(0, index).join("，");
	return !NEGATION_MARKERS.some((marker) => prefix.includes(marker));
}

/**
 * Whether a message is the explicit blocker override command.
 *
 * @param {unknown} text - User message text.
 * @returns {boolean}
 */
export function isApprovalOverride(text) {
	return cleanIntentText(text) === APPROVAL_OVERRIDE;
}

/**
 * Whether a message is a whole-message OFF command (`退出`/`关闭`). `/mode off`
 * is handled by the command handler.
 *
 * @param {unknown} text - User message text.
 * @returns {boolean}
 */
export function isOffCommand(text) {
	const value = cleanIntentText(text);
	return value === "退出" || value === "关闭";
}

/**
 * Whether any normalized clause is exactly one of the command phrases. Clause
 * matching keeps a combined sentence like `进入审查模式。独立审查` working
 * without treating `审查一下` as a command.
 *
 * @param {string} value - Cleaned message text.
 * @param {string[]} phrases - Accepted command phrases.
 * @returns {boolean}
 */
function isClauseCommand(value, phrases) {
	const accepted = new Set(phrases);
	return splitClauses(value).some((clause) => accepted.has(stripLeadConjunction(clause)));
}

/**
 * Whether the user asked for a self review (`审查`/`自审`).
 *
 * @param {unknown} text - User message text.
 * @returns {boolean}
 */
export function isSelfReviewRequest(text) {
	return isClauseCommand(cleanIntentText(text), ["审查", "自审", "审查计划", "审查实施"]);
}

/**
 * Whether the user asked for an independent review.
 *
 * @param {unknown} text - User message text.
 * @returns {boolean}
 */
export function isIndependentReviewRequest(text) {
	return isClauseCommand(cleanIntentText(text), ["独立审查", "独立评审", "请独立审查", "用独立审查员"]);
}

/**
 * Whether the user asked to cancel the pending/in-flight review.
 *
 * @param {unknown} text - User message text.
 * @returns {boolean}
 */
export function isCancelReviewRequest(text) {
	return isClauseCommand(cleanIntentText(text), ["取消审查", "取消独立审查", "取消评审", "取消自审"]);
}

/** Blocked-review decisions, accepted only while a blocker wait is active. */
const BLOCKED_DECISIONS = new Map([
	["修改", "revise"],
	["按意见修改", "revise"],
	["取消计划", "cancel"],
	["回到规划", "replan"],
	["忽略并留在审查", "ignore"]
]);

/**
 * Map one exact message to a blocked-review decision.
 *
 * @param {unknown} text - User message text.
 * @returns {"revise"|"cancel"|"replan"|"ignore"|null}
 */
export function isBlockedDecision(text) {
	return BLOCKED_DECISIONS.get(cleanIntentText(text)) ?? null;
}

/** @param {string} value @returns {boolean} */
function hasConditional(value) {
	if (CONDITIONAL_MARKERS.some((marker) => value.includes(marker))) return true;
	// "测试通过后进入…" is conditional; "然后进入…" is a sequence and stays allowed.
	return /(?<![然最随])后\s*(?:再)?\s*(?:进入|切换到|切换至|切到|转到|改用)/u.test(value);
}

/**
 * Detect one mode-switch intent in a message. Matching is intentionally loose
 * ("mode plan", "进入规划模式，先看 X", "先做 X，然后进入执行模式") but guards
 * against code fences, negations, conditionals, and multiple distinct targets.
 *
 * @param {unknown} text - User message text.
 * @returns {{target: string, reason?: string} | null} The intent, a blocked intent
 * with a reason (`conditional`/`multiple`), or null.
 */
export function detectModeIntent(text) {
	const value = String(stripQuoted(stripCode(String(text ?? "")))).trim().replace(/[。．.!！?？]+$/u, "").trim();
	if (value === "") return null;
	const matches = [];
	const push = (target, index) => {
		if (typeof target === "string") matches.push({ target, index });
	};
	for (const match of value.matchAll(/\/mode\s+([a-z]+)/giu)) push(ALIASES.get(match[1].toLowerCase()) ?? null, match.index ?? 0);
	for (const match of value.matchAll(/\bmode\s*[:：]?\s*([a-z]+)\b/giu)) push(ALIASES.get(match[1].toLowerCase()) ?? null, match.index ?? 0);
	for (const match of value.matchAll(/\b(?:enter|switch\s+to|use)\s+(research|innovate|plan|planning|execute|review|off)(?:\s+mode)?\b/giu)) {
		push(ALIASES.get(match[1].toLowerCase()) ?? null, match.index ?? 0);
	}
	for (const match of value.matchAll(new RegExp(`(${MODE_VERBS.join("|")})\\s*(${MODE_NAME_PATTERN})\\s*(?:模式)?`, "gu"))) {
		push(ALIASES.get(match[2]) ?? null, match.index ?? 0);
	}
	if (matches.length === 0) return null;
	matches.sort((left, right) => left.index - right.index);
	const targets = [...new Set(matches.map((match) => match.target))];
	if (targets.length > 1) return { target: null, reason: "multiple" };
	const first = matches[0];
	const prefix = value.slice(Math.max(0, first.index - 10), first.index);
	// Conditional wording is checked before negation so "如果没问题就进入…"
	// reports a conditional hint instead of being silently dropped by "没".
	if (hasConditional(value)) return { target: first.target, reason: "conditional" };
	if (NEGATION_MARKERS.some((marker) => prefix.includes(marker))) return null;
	return { target: first.target };
}

/** Allowed user-initiated mode transitions. OFF is accepted from every mode. */
export const TRANSITIONS = {
	RESEARCH: ["INNOVATE", "PLAN", "OFF"],
	INNOVATE: ["RESEARCH", "PLAN", "OFF"],
	PLAN: ["RESEARCH", "INNOVATE", "EXECUTE", "OFF"],
	EXECUTE: ["PLAN", "REVIEW", "OFF"],
	REVIEW: ["PLAN", "EXECUTE", "OFF"],
	OFF: ["RESEARCH"]
};

/**
 * Whether one user-initiated transition is allowed.
 *
 * @param {string|null} from - Current mode.
 * @param {string} to - Target mode.
 * @returns {boolean}
 */
export function canTransition(from, to) {
	if (to === "OFF") return true;
	if (from === "OFF") return to === "RESEARCH";
	if (from === null) return to === "RESEARCH";
	if (from === to) return true;
	return (TRANSITIONS[from] ?? []).includes(to);
}

/**
 * The non-OFF targets advertised in status and errors.
 *
 * @param {string|null} mode - Current mode.
 * @returns {string[]}
 */
export function allowedNext(mode) {
	if (mode === null) return ["RESEARCH"];
	return (TRANSITIONS[mode] ?? []).filter((target) => target !== "OFF");
}

/** The standard refusal prefix every guarded tool call sees. */
export function denyMessage(mode, detail) {
	const label = mode ?? "RESEARCH";
	const base = `[RIPER-5] 当前模式 ${label} 拒绝该调用。`;
	return detail === undefined || detail === "" ? base : `${base} ${detail}`;
}

/**
 * Whether one tool name is a file-mutating tool.
 *
 * @param {string} name - Tool name.
 * @returns {boolean}
 */
export function isWriteTool(name) {
	return WRITE_TOOLS.has(name);
}

/**
 * Whether one write-tool invocation actually mutates. `str_replace_editor`
 * exposes a read-only `view` command; every other command writes, and an
 * unknown command fails closed.
 *
 * @param {string} name - Tool name.
 * @param {Record<string, unknown>} [args] - Tool arguments.
 * @returns {boolean}
 */
export function isMutatingInvocation(name, args) {
	if (!isWriteTool(name)) return false;
	if (name === "str_replace_editor") return args?.command !== "view";
	return true;
}

/**
 * Extract every file path an `apply_patch` input touches.
 *
 * @param {unknown} input - The raw patch text.
 * @returns {string[]} Declared paths, deduplicated, in patch order.
 */
export function patchPaths(input) {
	if (typeof input !== "string") return [];
	const paths = [];
	const header = /^\*\*\* (?:Add|Update|Delete) File:[ \t]*(.+?)[ \t]*$/gm;
	const move = /^\*\*\* Move to:[ \t]*(.+?)[ \t]*$/gm;
	let match;
	while ((match = header.exec(input)) !== null) paths.push(match[1]);
	while ((match = move.exec(input)) !== null) paths.push(match[1]);
	return [...new Set(paths)];
}

/**
 * Resolve the paths one mutating tool call would touch.
 *
 * @param {string} name - Tool name.
 * @param {Record<string, unknown>} args - Tool arguments.
 * @returns {string[]} Declared paths (empty when the arguments are unusable).
 */
export function attemptedPaths(name, args) {
	if (name === "write" || name === "edit") {
		return typeof args?.file_path === "string" ? [args.file_path] : [];
	}
	if (name === "str_replace_editor") {
		return typeof args?.path === "string" ? [args.path] : [];
	}
	if (name === "apply_patch") return patchPaths(args?.input);
	return [];
}

/**
 * Split one `- 文件：` value into file tokens. Backticked tokens and the
 * remaining text are both kept; the old implementation dropped the unquoted
 * remainder whenever one backticked token existed.
 *
 * @param {string} value - The right-hand side of a file line.
 * @returns {string[]} Trimmed, non-empty, deduplicated file tokens.
 */
export function parseFileTokens(value) {
	const raw = String(value ?? "").trim();
	const quoted = [...raw.matchAll(/`([^`]+)`/gu)].map((match) => match[1].trim()).filter((token) => token !== "");
	const remainder = raw.replace(/`[^`]+`/gu, " ");
	const uncommented = remainder.replace(/[（(][^()（）]*[)）]\s*$/u, "").trim();
	const tokens = uncommented
		.split(/[、,，;；]/u)
		// A trailing parenthetical is an annotation, not part of the path.
		.map((token) => token.replace(/[（(][^()（）]*[)）]\s*$/u, "").trim())
		.filter((token) => token !== "");
	return [...new Set([...quoted, ...tokens])];
}

/** The change-contract section titles a plan may use. */
const CHANGE_MARKERS = new Set(["[更改规划]", "[changes]"]);

/**
 * Normalize one line that may introduce the change contract. A marker line is
 * the bare token, optionally wrapped in emphasis, optionally written as a
 * heading, and optionally followed by a colon: `[更改规划]`, `## [更改规划]`,
 * `**[更改规划]**`, `[changes]:`.
 *
 * @param {string} line - Raw plan line.
 * @returns {string | null} Canonical marker, or null when the line is not one.
 */
function normalizeMarkerLine(line) {
	if (typeof line !== "string") return null;
	const text = line
		.trim()
		.replace(/^#{1,6}\s*/u, "")
		.replace(/[：:]\s*$/u, "")
		.replace(/^\*{1,2}\s*/u, "")
		.replace(/\s*\*{1,2}$/u, "")
		.trim()
		.toLowerCase();
	return CHANGE_MARKERS.has(text) ? text : null;
}

/** @returns {{line: string, fenced: boolean}[]} Lines with fence state. */
function scanLines(text) {
	const out = [];
	let fence = null;
	for (const line of text.split(/\r?\n/u)) {
		const marker = /^\s*(`{3,}|~{3,})/u.exec(line);
		if (marker !== null) {
			const run = marker[1];
			if (fence === null) {
				fence = { char: run[0], length: run.length };
			} else if (run[0] === fence.char && run.length >= fence.length) {
				fence = null;
			}
			out.push({ line, fenced: true });
			continue;
		}
		out.push({ line, fenced: fence !== null });
	}
	return out;
}

/**
 * Split the plan into sections. A level-2 heading and a change-marker line both
 * end the previous section, so the marker block never lends its content to the
 * section above it. Lines before the first heading form an orphan section whose
 * empty title matches no alias.
 *
 * @returns {{title: string, marker: boolean, entries: {line: string, fenced: boolean}[]}[]}
 */
function splitSections(lines) {
	const sections = [{ title: "", marker: false, entries: [] }];
	for (const entry of lines) {
		if (!entry.fenced) {
			const marker = normalizeMarkerLine(entry.line);
			if (marker !== null) {
				sections.push({ title: marker, marker: true, entries: [] });
				continue;
			}
			const heading = /^##\s+(.+?)\s*$/u.exec(entry.line);
			if (heading !== null) {
				sections.push({ title: heading[1].trim(), marker: false, entries: [] });
				continue;
			}
		}
		sections.at(-1).entries.push(entry);
	}
	return sections;
}

/** @returns {object | null} The first section whose title matches an alias. */
function sectionFor(sections, aliases) {
	const wanted = new Set(aliases.map((alias) => alias.toLowerCase()));
	for (const section of sections) {
		if (wanted.has(section.title.toLowerCase())) return section;
	}
	return null;
}

/**
 * @param {{entries: {line: string, fenced: boolean}[]} | null} section - Section.
 * @returns {string} Trimmed section body; fenced lines are content too, so a
 * verification block written as a fence still counts as a non-empty section.
 */
function sectionText(section) {
	if (section === null) return "";
	return section.entries
		.map((entry) => entry.line)
		.join("\n")
		.trim();
}

/**
 * Parse a plan document into steps and a contract. The parser is deliberately
 * small and fence-aware: examples inside fenced code never become contract
 * files or step numbers.
 *
 * @param {unknown} plan - Submitted plan text.
 * @param {number} [maxChars] - Optional length cap.
 * @returns {{files: string[], hash: string, text: string}}
 */
export function parsePlanDocument(plan, maxChars = 60_000) {
	if (typeof plan !== "string") throw new Error("plan 必须是字符串");
	const text = plan.trim();
	if (text === "") throw new Error("plan 不能为空");
	if (text.length > maxChars) throw new Error(`plan 过长（上限 ${maxChars} 字符）`);
	if (!/^#\s+\S/u.test(text)) throw new Error("plan 必须以一级标题（# 标题）开头，例如 `# 修复登录重试`");

	const lines = scanLines(text);
	const sections = splitSections(lines);
	const goal = sectionFor(sections, ["目标", "goals", "goal"]);
	if (goal === null || sectionText(goal) === "") throw new Error("plan 必须包含非空的 `## 目标` 段");
	const steps = sectionFor(sections, ["步骤", "steps", "step"]);
	if (steps === null) throw new Error("plan 必须包含 `## 步骤` 段");
	const verification = sectionFor(sections, ["验证方式", "verification", "verify"]);
	if (verification === null || sectionText(verification) === "") throw new Error("plan 必须包含非空的 `## 验证方式` 段");

	const numbers = [];
	for (const entry of steps.entries) {
		if (entry.fenced) continue;
		// Only a column-zero number counts: an indented sub-list is content.
		const match = /^(\d+)\.\s+\S/u.exec(entry.line);
		if (match !== null) numbers.push(Number(match[1]));
	}
	if (numbers.length === 0) throw new Error("`## 步骤` 必须包含从 1 开始的编号列表（`1. ...`）");
	let expected = 1;
	for (const count of numbers) {
		if (count !== expected) throw new Error(`plan 的编号列表必须从 1 开始且连续（期望 ${expected}，发现 ${count}）`);
		expected += 1;
	}

	// File lines may live under the step they belong to or in the optional
	// change-contract section; both forms feed the same contract.
	const fileLine = /^\s*[-*]\s*(?:文件|File)\s*[:：]\s*(.+)$/iu;
	const files = [];
	for (const section of sections) {
		for (const entry of section.entries) {
			if (entry.fenced) continue;
			const match = fileLine.exec(entry.line);
			if (match === null) continue;
			if (section !== steps && section.marker !== true) {
				throw new Error("`- 文件：` 行必须放在 `## 步骤` 或 `[更改规划]` 段内");
			}
			for (const token of parseFileTokens(match[1])) {
				if (!files.includes(token)) files.push(token);
			}
		}
	}
	// A plan may declare no files (work that does not touch the filesystem).
	// EXECUTE then runs with a read-only sandbox and no writable contract.
	return { files, hash: sha256(text), text };
}

/**
 * Validate a RIPER-5 plan document and extract its contract.
 *
 * @param {unknown} plan - The submitted plan text.
 * @param {number} [maxChars] - Optional length cap.
 * @returns {{files: string[], hash: string, text: string}} Validated plan.
 */
export function validatePlan(plan, maxChars = 60_000) {
	return parsePlanDocument(plan, maxChars);
}

/** SHA-256 hex digest of a UTF-8 string. */
export function sha256(value) {
	return createHash("sha256").update(value, "utf8").digest("hex");
}

/**
 * Mint a plan id that carries its creation time (uniqueness only).
 *
 * @param {string} hash - Plan digest.
 * @param {number} [now] - Epoch milliseconds.
 * @returns {string} Plan id.
 */
export function createPlanId(hash, now = Date.now()) {
	return `riper-${hash.slice(0, 12)}-${now.toString(36)}`;
}

/**
 * Normalize a declared or attempted file path to an absolute path.
 *
 * @param {unknown} value - Path as written in a plan or tool argument.
 * @param {string} cwd - Session working directory.
 * @returns {string | null} Absolute normalized path, or null when unusable.
 */
export function normalizePath(value, cwd) {
	if (typeof value !== "string") return null;
	const path = value.trim();
	if (path === "") return null;
	return isAbsolute(path) ? normalize(path) : resolve(cwd, path);
}

/**
 * Case-folded path key used for contract comparison. Windows paths are
 * case-insensitive, so exact string comparison would reject a legitimate write
 * that differs only in casing.
 *
 * @param {unknown} value - Declared or attempted path.
 * @param {string} cwd - Session working directory.
 * @returns {string | null} Comparable key, or null when unusable.
 */
export function pathKey(value, cwd) {
	const absolute = normalizePath(value, cwd);
	if (absolute === null) return null;
	return process.platform === "win32" ? absolute.toLowerCase() : absolute;
}

/**
 * Whether one attempted path is covered by an approved contract.
 *
 * Declared files are resolved against the directory captured when the plan was
 * submitted, never against the caller's current directory; otherwise a later
 * `cd` would re-point the same relative contract entry at another file.
 *
 * @param {{files: string[], base?: string} | null | undefined} contract - Approved contract.
 * @param {unknown} candidate - Attempted path.
 * @param {string} cwd - Current session working directory.
 * @returns {boolean} Exact-file membership after normalization.
 */
export function contractAllows(contract, candidate, cwd) {
	if (contract === null || contract === undefined) return false;
	if (typeof contract.base !== "string" || contract.base === "") return false;
	const target = pathKey(candidate, cwd);
	if (target === null) return false;
	for (const declared of contract.files) {
		if (pathKey(declared, contract.base) === target) return true;
	}
	return false;
}

/**
 * Whether one path lives under a root directory. Windows comparison is
 * case-insensitive and different drives never match.
 *
 * @param {unknown} file - Declared or attempted path.
 * @param {unknown} root - Workspace root.
 * @param {string} [cwd] - Session working directory.
 * @returns {boolean}
 */
export function withinRoot(file, root, cwd = process.cwd()) {
	const target = pathKey(file, cwd);
	const base = pathKey(root, cwd);
	if (target === null || base === null) return false;
	if (target === base) return true;
	return target.startsWith(base.endsWith(sep) ? base : `${base}${sep}`);
}

/**
 * Resolve the directory a tool call's relative path uses.
 *
 * The session header keeps the original project, but `working-directory`
 * changes move the effective directory used by the fs tools; a contract must
 * be matched against the same base those tools use. Prefer the working-directory
 * service, fall back to the immutable header, then the deployment workspace.
 *
 * @param {{header?: {cwd?: string}} | undefined} session - Calling session.
 * @param {{get?: (session: object) => string} | undefined} workingDirectory - Working-directory service, when mounted.
 * @param {string} workspaceRoot - Deployment workspace root.
 * @returns {string} Absolute base directory.
 */
export function effectiveCwdOf(session, workingDirectory, workspaceRoot) {
	if (workingDirectory !== undefined && typeof workingDirectory?.get === "function") {
		try {
			const value = workingDirectory.get(session);
			if (typeof value === "string" && value.trim() !== "") return value;
		} catch {
			// fall through to the immutable header
		}
	}
	const header = session?.header?.cwd;
	if (typeof header === "string" && header !== "") return header;
	if (typeof workspaceRoot === "string" && workspaceRoot !== "") return workspaceRoot;
	return process.cwd();
}

/**
 * Whether a session header marks a subagent-origin session.
 *
 * @param {{origin?: string} | null | undefined} header - Session header.
 * @returns {boolean}
 */
export function isSubagentSession(header) {
	return header?.origin === "subagent";
}

/**
 * The durable direct creator of a session, when recorded.
 *
 * @param {{header?: {parentSession?: string}} | undefined} session - Session.
 * @returns {string | null}
 */
export function parentSessionIdOf(session) {
	const value = session?.header?.parentSession;
	return typeof value === "string" && value !== "" ? value : null;
}

/**
 * Whether a session header marks a fork-inherited prefix. A seeded session is
 * a new root for this plugin's purposes, even though DSH records it as a
 * subagent child.
 *
 * @param {{isSeeded?: boolean} | null | undefined} header - Session header.
 * @returns {boolean}
 */
export function isSeededFork(header) {
	return header?.isSeeded === true;
}

/**
 * The only mode a subagent session may inherit from its creator. Approval is
 * never inherited: an EXECUTE parent yields a read-only RESEARCH child, so a
 * spawned or forked session can never write the parent's contract files.
 *
 * @param {unknown} parentMode - Parent's committed mode.
 * @returns {string} Safe inherited mode.
 */
export function childInheritedMode(parentMode) {
	return typeof parentMode === "string" && parentMode !== "EXECUTE" && parentMode !== "OFF" && MODES.includes(parentMode) ? parentMode : "RESEARCH";
}

/**
 * Whether a session belongs to the subagent tree rooted at `rootSessionId`,
 * walking the durable `parentSession` chain. Seeded forks are roots, and a
 * chain that reaches a seeded ancestor stops: a fork's children belong to the
 * fork, not to the original tree.
 *
 * @param {{header?: {parentSession?: string, isSeeded?: boolean}} | undefined} session - Candidate session.
 * @param {string} rootSessionId - Root session id.
 * @param {Map<string, {parentSession?: string, isSeeded?: boolean}>} headerById - Live session headers keyed by session id.
 * @returns {boolean}
 */
export function isDescendantSession(session, rootSessionId, headerById) {
	const header = session?.header;
	if (header === undefined || header === null || header.isSeeded === true) return false;
	let id = header.parentSession;
	const seen = new Set();
	while (typeof id === "string" && id !== "" && !seen.has(id)) {
		if (id === rootSessionId) return true;
		seen.add(id);
		const parent = headerById.get(id);
		if (parent === undefined || parent.isSeeded === true) return false;
		id = parent.parentSession;
	}
	return false;
}

/**
 * Keep only jobs owned by one exact session. DSH's `jobs.list` also returns
 * ownerless host jobs, which must never be killed on behalf of a session.
 *
 * @param {unknown[]} rows - Job views.
 * @param {string} sessionId - Owning session id.
 * @returns {Record<string, unknown>[]}
 */
export function ownedJobRows(rows, sessionId) {
	if (!Array.isArray(rows)) return [];
	return rows.filter((row) => row !== null && typeof row === "object" && row.owner === sessionId);
}

/**
 * Decide whether one tool call is admissible under the current state.
 *
 * This is the pure core of the tool gate: it never reads DSH services, so the
 * decision matrix can be unit-tested. It is fail-closed everywhere the state is
 * ambiguous (uninitialized session, unparsable path, unparsable sandbox).
 *
 * @param {object} input - Decision inputs.
 * @param {"RESEARCH"|"INNOVATE"|"PLAN"|"EXECUTE"|"REVIEW"|"OFF"|null} input.mode - Committed mode.
 * @param {boolean} [input.planApproved] - Approval flag from the stored state.
 * @param {string | null} [input.planId] - Approved plan id.
 * @param {{files: string[], hash?: string} | null} [input.contract] - Approved contract.
 * @param {string} input.name - Tool name.
 * @param {Record<string, unknown>} [input.args] - Tool arguments.
 * @param {string} [input.cwd] - Session working directory for path matching.
 * @param {Record<string, unknown>} [input.config] - Effective plugin config.
 * @param {string | null} [input.sandboxMode] - Resolved sandbox for command tools.
 * @returns {string | undefined} Refusal text, or undefined when allowed.
 */
export function guardDecision(input) {
	const {
		mode = null,
		planApproved = false,
		planId = null,
		contract = null,
		name,
		args = {},
		cwd = process.cwd(),
		config = {},
		sandboxMode = null
	} = input ?? {};
	if (typeof name !== "string" || name === "") return denyMessage(mode, "工具名为空，已按 fail-closed 拒绝。");
	const denyTools = Array.isArray(config.denyTools) ? config.denyTools : [];
	const denyPrefixes = Array.isArray(config.denyPrefixes) ? config.denyPrefixes : [];
	if (denyTools.includes(name) || denyPrefixes.some((prefix) => prefix !== "" && name.startsWith(prefix))) {
		return denyMessage(mode, `工具 ${name} 已被 denyTools/denyPrefixes 拒绝。`);
	}
	if (mode === "OFF") return undefined;

	const shellTools = new Set([...SHELL_TOOLS, ...(Array.isArray(config.shellTools) ? config.shellTools : [])]);
	const isShell = shellTools.has(name);
	const isTerminal = name.startsWith("terminal_");
	const isMcp = name.startsWith("mcp__");
	const mcpPatterns = Array.isArray(config.mcpReadOnlyTools) ? config.mcpReadOnlyTools : [];
	const mcpAllowed = mcpPatterns.some((pattern) => typeof pattern === "string" && (pattern.endsWith("*") ? name.startsWith(pattern.slice(0, -1)) : name === pattern));
	const pluginAction = typeof args?.action === "string" ? args.action : null;
	const pluginManagerRead = name === "plugin_manager" && pluginAction !== null && PLUGIN_MANAGER_READ_ACTIONS.has(pluginAction);
	const isManagement = name === "create_worktree" || (name === "plugin_manager" && !pluginManagerRead);

	if (mode === null || mode === undefined) {
		// Fail closed while the first pre-step has not committed the state: the
		// sandbox may still be the pre-engagement, write-capable one.
		const fenced = isWriteTool(name) || SCHEDULE_TOOLS.has(name) || OFFICE_WRITE_TOOLS.has(name) || isShell || name === "run_code" || isManagement || name === "plugin_manager" || isTerminal || isMcp;
		if (fenced) return denyMessage("RESEARCH", "会话尚未完成 RIPER-5 初始化，写入类、命令类与管理类工具已按 fail-closed 拒绝。");
		return undefined;
	}

	if (mode === "EXECUTE") {
		// Only file-mutating tools need an approved contract; read-only work is
		// never blocked just because a contract is missing.
		if (!isMutatingInvocation(name, args)) return undefined;
		const validPlan = planApproved === true && typeof planId === "string" && contract !== null && Array.isArray(contract?.files) && typeof contract?.base === "string" && contract.base !== "";
		if (!validPlan) return denyMessage("EXECUTE", "没有有效的已批准计划（planId/contract/base），禁止写入；请回到 PLAN 重新提交计划。");
		if (contract.files.length === 0) return denyMessage("EXECUTE", "契约未声明文件，EXECUTE 下不可写；请在计划中列出 `- 文件：`。");
		const paths = attemptedPaths(name, args);
		if (paths.length === 0) return denyMessage("EXECUTE", `无法从 ${name} 的参数解析目标文件，已按 fail-closed 拒绝。`);
		for (const path of paths) {
			if (!contractAllows(contract, path, cwd)) {
				return denyMessage("EXECUTE", `路径 ${path} 不在批准契约内（${contract.files.join("、")}）。`);
			}
		}
		return undefined;
	}

	// RESEARCH / INNOVATE / PLAN / REVIEW are read-only.
	if (isMutatingInvocation(name, args) || SCHEDULE_TOOLS.has(name)) {
		return denyMessage(mode, `工具 ${name} 属于写入类操作；写入需要先 /mode plan 提交计划并获批准。`);
	}
	if (OFFICE_WRITE_TOOLS.has(name)) {
		return denyMessage(mode, `工具 ${name} 会写 Office 私有输出；非 EXECUTE 模式不可用。`);
	}
	if (isManagement) {
		return denyMessage(mode, `工具 ${name} 会修改 profile 或工作树，非 EXECUTE 模式不可用。`);
	}
	if (isTerminal && !TERMINAL_READ_TOOLS.has(name)) {
		return denyMessage(mode, `工具 ${name} 属于终端写操作，非 EXECUTE 模式不可用。`);
	}
	if (isMcp && !mcpAllowed) {
		return denyMessage(mode, `工具 ${name} 不在 mcpReadOnlyTools 白名单内，非 EXECUTE 模式不可用。`);
	}
	if (isShell) {
		if (args?.sandbox_permissions !== undefined) {
			return denyMessage(mode, `${name} 的 sandbox_permissions 提权参数在此模式被拒绝。`);
		}
		if (config.strictBash === true) return denyMessage(mode, "strictBash 已开启：非 EXECUTE 模式禁止 shell 命令。");
		return undefined;
	}
	if (name === "run_code") {
		if (args?.sandbox_permissions !== undefined) {
			return denyMessage(mode, `${name} 的 sandbox_permissions 提权参数在此模式被拒绝。`);
		}
		if (typeof sandboxMode !== "string" || sandboxMode === "") {
			return denyMessage(mode, "无法解析当前沙箱，run_code 已按 fail-closed 拒绝。");
		}
		if (sandboxMode !== "read-only") {
			return denyMessage(mode, `当前沙箱为 ${sandboxMode}（非只读），run_code 被拒绝以防绕过只读闸。`);
		}
	}
	return undefined;
}
