/**
 * dsh-riper5 — RIPER-5 as a durable session state machine for DeepSeek Harness.
 *
 * The plugin contributes three gates around one folded state:
 *
 * 1. a sandbox gate: only EXECUTE runs with a write-capable sandbox (and an
 *    empty contract keeps even EXECUTE read-only),
 * 2. a tool guard: non-EXECUTE modes reject every mutating tool, and EXECUTE
 *    only admits writes to the approved plan's contract files,
 * 3. a system-prompt section: the current mode's obligations and the contract.
 *
 * The state is plugin-owned and persisted through the Harness storage domain
 * (`ctx.storageDomain`), one record per session: reads are synchronous from
 * memory, writes are durable, so resume and restart reload it and compaction
 * leaves it untouched. A plugin must not append its own session event type — a
 * reader that does not know the type refuses to reopen the session — so nothing
 * here touches the event vocabulary (only the Harness-native `sandbox/mode`).
 * A fork starts a new session id with no stored record, so it never inherits an
 * approval.
 *
 * @module dsh-riper5
 */

import {
	CONCLUSION_DEVIATION,
	CONCLUSION_MATCH,
	allowedNext,
	canTransition,
	childInheritedMode,
	createPlanId,
	denyMessage,
	detectModeIntent,
	effectiveCwdOf,
	guardDecision,
	isApprovalCommand,
	isApprovalOverride,
	isBlockedDecision,
	isCancelReviewRequest,
	isDescendantSession,
	isIndependentReviewRequest,
	isOffCommand,
	isSeededFork,
	isSelfReviewRequest,
	isSubagentSession,
	ownedJobRows,
	parentSessionIdOf,
	resolveModeToken,
	validatePlan,
	withinRoot
} from "./protocol.js";
import {
	FINDINGS_SCHEMA,
	REVIEW_SCHEMA,
	SELF_REVIEW_RULES,
	buildReviewPrompt,
	isLocalReviewProvider,
	normalizeReviewFindings,
	reviewerToolDenied
} from "./review.js";
import {
	appendAudit,
	applyMode,
	applyNotice,
	applyPlan,
	applyPlanReview,
	applyReview,
	compactFindings,
	hasApprovedPlan,
	hasCleanDraft,
	hasPlanDraft,
	hasReviewForDraft,
	initialState,
	normalizeState,
	stateRecordSchema
} from "./state.js";

/**
 * Storage-domain declaration for the per-session RIPER-5 records.
 *
 * Declared inline rather than through `defineDomain` so the plugin keeps
 * resolving with zero package imports: `defineDomain` only validates these
 * fields and returns the same object, and `domainTable` only wraps a schema.
 */
const STATE_DOMAIN = {
	name: "riper5",
	version: 1,
	/** One document per session (`<storage root>/riper5/sessions/<session id>.json`). */
	layout: "per-record",
	/** One damaged record must not disable persistence for every other session. */
	invalidRecords: "backup-and-skip",
	tables: { sessions: { valueSchema: stateRecordSchema } }
};

/** The plugin's registered name. */
export const name = "dsh-riper5";

/** Default deployment configuration; every key is overridable by the patch entry. */
const DEFAULT_CONFIG = {
	/** Write the session sandbox event that enforces each mode. */
	manageSandbox: true,
	/** Deny `bash` outright in every mode except EXECUTE. */
	strictBash: false,
	/** `workspace-write` for EXECUTE, or `restore` to reuse the pre-engagement mode. */
	executeMode: "workspace-write",
	/** Whole sentences such as "进入规划模式" advance the mode from the text lane. */
	textModeSwitch: true,
	/** `on-request` reviews only when the user asks; `auto-self` requires a self review before approval. */
	reviewMode: "on-request",
	/** Sandbox for EXECUTE when the plan declared no files. */
	emptyContractSandbox: "read-only",
	/** Enforce the user-facing mode transition matrix. */
	strictTransitions: true,
	/** Subagent provider used for independent review; must be a spawn-like provider. */
	reviewProvider: "spawn",
	/** Maximum time to wait for one independent review. */
	reviewTimeoutMs: 600_000,
	/** Optional agent preset for the reviewer; requires an independent provider. */
	reviewAgentPreset: null,
	/** Optional provider/model/reasoningEffort/maxTokens override for the reviewer. */
	reviewAgentOptions: null,
	/** Allow a context-inheriting provider (fork) as reviewer; off by default. */
	allowContextInheritingReviewer: false,
	/** Exact tool names always denied. */
	denyTools: [],
	/** Tool-name prefixes always denied. */
	denyPrefixes: [],
	/** Extra tool names treated as shell commands (guard treats these as command tools). */
	shellTools: ["bash", "pwsh", "powershell", "shell"],
	/** MCP tool names/prefixes that are read-only and may run outside EXECUTE. */
	mcpReadOnlyTools: [],
	/** Kill descendants' jobs and close their terminals when leaving EXECUTE. */
	revokeRunningWork: true
};

/** Keys removed in 0.8.0, with the migration text shown at load time. */
const LEGACY_CONFIG = {
	reviewPolicy: "已移除；请改用 reviewMode: \"on-request\" | \"auto-self\"；独立审查改为用户说「独立审查」",
	autoApproveText: "已移除；批准改为用户发送「进入执行模式」",
	reviewProtectedPaths: "已移除；审查不再按路径分级",
	reviewLowRiskPaths: "已移除；审查不再按路径分级",
	reviewScopedTimeoutMs: "已移除；审查不再分档"
};

/** Per-mode obligations injected into the system prompt. */
const MODE_SECTIONS = {
	RESEARCH: [
		"### RESEARCH（研究）",
		"- 只读；禁写/改配置。",
		"- read/grep/glob/只读 shell 取证，标证据（文件:行）。",
		"- 只报事实、未知、风险；不主动给方案。"
	].join("\n"),
	INNOVATE: [
		"### INNOVATE（方案构思）",
		"- 只读。",
		"- 至少两案对比做法/优缺点/风险/验证/成本，给推荐。",
		"- 用户选定后再进 PLAN。"
	].join("\n"),
	PLAN: [
		"### PLAN（规划）",
		"- 只读；产出只有 `propose_plan`。",
		"- 计划含标题、`## 目标`、连续编号 `## 步骤`、`## 验证方式`；`- 文件：<路径>` 可选。",
		"- 提交后把计划正文完整展示给用户，等待命令：审查 / 独立审查 / 进入执行模式 / 修改 / 取消计划。",
		"- 不自行批准，不自动修订；blockers=0 时用户说「审查」才按自审规范提交 findings。",
		"- blockers>0 时自审被禁：请修改计划、独立审查或取消计划。",
		"- 审查完成后立即用一条普通消息汇报 blockers/findings/下一步；阻断时停止调用工具并等待用户决定。",
		SELF_REVIEW_RULES
	].join("\n"),
	EXECUTE: [
		"### EXECUTE（执行）",
		"- 只改契约内文件。",
		"- 契约只管 write/edit/apply_patch/str_replace_editor；shell 与 run_code 不受契约约束。",
		"- 空契约时沙箱只读，无法写入任何文件。",
		"- 按序实施并逐文件报结果；偏离即停写 blocker。",
		"- 完成后请用户 `/mode review`。"
	].join("\n"),
	REVIEW: [
		"### REVIEW（审查）",
		"- 只读。",
		"- blockers=0 时默认自审：调用 `submit_review` 并提交 findings（每条带证据）；用户要求独立审查时不要传 findings。",
		"- blockers>0 时自审被禁：请回到规划、独立审查或忽略并留在审查。",
		"- 审查完成后立即用一条普通消息汇报 blockers/findings/下一步；阻断时停止调用工具并等待用户决定，不要自动重试。",
		SELF_REVIEW_RULES
	].join("\n")
};

/**
 * Validate and freeze the deployment config. Unknown or removed keys fail at
 * load so a typo cannot silently disable a gate.
 *
 * @param {unknown} raw - Raw plugin config.
 * @returns {typeof DEFAULT_CONFIG} Validated config.
 */
export function resolveConfig(raw) {
	const config = raw ?? {};
	if (typeof config !== "object" || Array.isArray(config)) throw new Error("dsh-riper5 配置必须是对象");
	const unknown = Object.keys(config).filter((key) => !Object.hasOwn(DEFAULT_CONFIG, key));
	if (unknown.length > 0) {
		const legacy = unknown.filter((key) => Object.hasOwn(LEGACY_CONFIG, key));
		if (legacy.length > 0) {
			throw new Error(`dsh-riper5 0.8.0 配置迁移：${legacy.map((key) => `${key} ${LEGACY_CONFIG[key]}`).join("；")}`);
		}
		throw new Error(`dsh-riper5 配置包含未知键：${unknown.join(", ")}（可用：${Object.keys(DEFAULT_CONFIG).join(", ")}）`);
	}
	const merged = { ...DEFAULT_CONFIG, ...config };
	for (const key of ["manageSandbox", "strictBash", "textModeSwitch", "strictTransitions", "allowContextInheritingReviewer", "revokeRunningWork"]) {
		if (typeof merged[key] !== "boolean") throw new Error(`dsh-riper5 配置 ${key} 必须是布尔值`);
	}
	if (merged.executeMode !== "workspace-write" && merged.executeMode !== "restore") {
		throw new Error('dsh-riper5 配置 executeMode 只能是 "workspace-write" 或 "restore"');
	}
	if (merged.reviewMode !== "on-request" && merged.reviewMode !== "auto-self") {
		throw new Error('dsh-riper5 配置 reviewMode 只能是 "on-request" 或 "auto-self"');
	}
	if (merged.emptyContractSandbox !== "read-only" && merged.emptyContractSandbox !== "workspace-write") {
		throw new Error('dsh-riper5 配置 emptyContractSandbox 只能是 "read-only" 或 "workspace-write"');
	}
	for (const key of ["denyTools", "denyPrefixes", "shellTools", "mcpReadOnlyTools"]) {
		if (!Array.isArray(merged[key]) || merged[key].some((entry) => typeof entry !== "string")) {
			throw new Error(`dsh-riper5 配置 ${key} 必须是字符串数组`);
		}
		merged[key] = merged[key].filter((entry) => entry !== "");
	}
	if (!Number.isSafeInteger(merged.reviewTimeoutMs) || merged.reviewTimeoutMs <= 0 || merged.reviewTimeoutMs > 2_147_483_647) throw new Error("dsh-riper5 配置 reviewTimeoutMs 必须是 1..2147483647 的整数");
	if (typeof merged.reviewProvider !== "string" || merged.reviewProvider.trim() === "") throw new Error("dsh-riper5 配置 reviewProvider 必须是非空字符串");
	if (merged.reviewAgentPreset !== null && (typeof merged.reviewAgentPreset !== "string" || merged.reviewAgentPreset.trim() === "")) {
		throw new Error("dsh-riper5 配置 reviewAgentPreset 必须是 null 或非空字符串");
	}
	if (merged.reviewAgentOptions !== null) {
		const options = merged.reviewAgentOptions;
		if (typeof options !== "object" || Array.isArray(options)) throw new Error("dsh-riper5 配置 reviewAgentOptions 必须是 null 或对象");
		const allowed = ["provider", "model", "reasoningEffort", "maxTokens"];
		const unknownOptions = Object.keys(options).filter((key) => !allowed.includes(key));
		if (unknownOptions.length > 0) throw new Error(`dsh-riper5 配置 reviewAgentOptions 包含未知键：${unknownOptions.join(", ")}（可用：${allowed.join(", ")}）`);
		for (const key of ["provider", "model", "reasoningEffort"]) {
			if (options[key] !== undefined && (typeof options[key] !== "string" || options[key].trim() === "")) throw new Error(`dsh-riper5 配置 reviewAgentOptions.${key} 必须是非空字符串`);
		}
		if (options.provider !== undefined && options.provider !== merged.reviewProvider) {
			throw new Error("dsh-riper5 配置 reviewAgentOptions.provider 必须与 reviewProvider 一致；独立审查只允许一个 provider");
		}
		if (options.maxTokens !== undefined && (!Number.isSafeInteger(options.maxTokens) || options.maxTokens <= 0)) throw new Error("dsh-riper5 配置 reviewAgentOptions.maxTokens 必须是正整数");
	}
	return merged;
}

/**
 * Read a user message's plain text.
 *
 * @param {{content?: unknown}} message - Inbox message.
 * @returns {string} Concatenated text blocks.
 */
function messageText(message) {
	const content = message?.content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((block) => block !== null && typeof block === "object" && block.type === "text" && typeof block.text === "string")
		.map((block) => block.text)
		.join("\n")
		.trim();
}

/**
 * Validate and bound a self-review basis list.
 *
 * @param {unknown} value - Raw `basis` argument.
 * @returns {string[] | null}
 */
function normalizeBasis(value) {
	if (value === undefined || value === null) return null;
	if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) throw new Error("basis 必须是字符串数组");
	const items = value
		.map((item) => item.trim().slice(0, 500))
		.filter((item) => item !== "")
		.slice(0, 20);
	return items.length === 0 ? null : items;
}

/** Render blockers as a numbered list for tool results and notices. */
function blockerList(findings) {
	return findings
		.filter((finding) => finding.severity === "blocker")
		.map((finding, index) => `${index + 1}. ${finding.file ?? "未指定文件"}${finding.line === null ? "" : `:${finding.line}`} — ${finding.evidence}`)
		.join("\n");
}

/** The plugin entry point. */
export default {
	name,
	async apply(ctx, rawConfig) {
		const cfg = resolveConfig(rawConfig);
		/** Sessions whose initial/fork state has been reconciled once. */
		const initialized = new WeakSet();
		/** Child session ids currently acting as independent reviewers. */
		const reviewerSessions = new Set();
		/** Session ids with a review tool call in flight. */
		const reviewing = new Set();
		/** Sessions whose review result still needs a user-visible assistant report. */
		const reportLocks = new WeakSet();
		/** Parent session id → the active independent-review activation. */
		const activeReviews = new Map();
		/** Parent session id → monotone generation; cancel/off invalidates in-flight results. */
		const reviewGenerations = new Map();
		/** Session id → committed state; hydrated from storage before any listener runs. */
		const states = new Map();
		/** Session id → tail of the durable write chain, so puts keep their order. */
		const writeChains = new Map();
		/** Session id → last storage write error, shown in status instead of being swallowed. */
		const persistErrors = new Map();
		/**
		 * Disposers for every service registration. The services bind registrations
		 * to their own context, so without explicit release a plugin reload would
		 * duplicate guards/sections/tools (or fail on a reserved name).
		 */
		const disposers = [];
		ctx.effect(() => () => {
			for (const dispose of disposers.splice(0).reverse()) {
				try {
					const result = dispose();
					if (result !== null && typeof result?.then === "function") result.catch(() => {});
				} catch {
					// best-effort: a failing disposer must not block the rest
				}
			}
		}, "riper5:dispose");

		await ctx.inject(["tools", "systemPrompt", "sandboxPolicy", "agents"], async (inner) => {
			/**
			 * Open the per-session state domain and hydrate the in-memory map, so
			 * every read below is synchronous and every later write is durable.
			 * Storage is optional: without it the gates still work from memory, and
			 * a restart simply re-engages at RESEARCH (read-only), never fail-open.
			 */
			const storageDomain = inner.get("storageDomain");
			let store = null;
			if (storageDomain === undefined) {
				inner.logger.warn("dsh-riper5: 当前部署没有 storageDomain 服务，模式状态只在内存中保存，重启后会话回到 RESEARCH。");
			} else {
				try {
					const domain = await storageDomain.open(STATE_DOMAIN);
					store = domain.table("sessions");
					for (const [key, value] of store.entries()) states.set(String(key), normalizeState(value));
					disposers.push(() => Promise.allSettled([...writeChains.values()]).then(() => domain.close()));
				} catch (error) {
					inner.logger.warn("dsh-riper5: 打开状态存储失败，本次运行只在内存中保存模式状态：%o", error);
				}
			}

			/** @returns {ReturnType<typeof initialState>} The committed state. */
			const stateOf = (session) => states.get(String(session.id)) ?? initialState();

			/** A short, user-visible description of this session's storage health. */
			const storageStatus = (session) => {
				if (store === null) return "仅内存（重启回到 RESEARCH）";
				const error = persistErrors.get(String(session.id));
				return error === undefined ? "持久化" : `写入失败：${error}`;
			};

			/** Commit one next state: memory now, storage in write order. */
			const commitState = (session, next) => {
				const id = String(session.id);
				const record = { ...next, updatedAt: Date.now() };
				states.set(id, record);
				if (store !== null) {
					const previous = writeChains.get(id) ?? Promise.resolve();
					const write = previous.then(() => store.put(id, record)).then(
						() => {
							persistErrors.delete(id);
						},
						(error) => {
							persistErrors.set(id, error instanceof Error ? error.message : String(error));
							inner.logger.warn("dsh-riper5: 持久化会话状态失败：%o", error);
						}
					);
					writeChains.set(id, write.catch(() => {}));
				}
				return record;
			};

			/** Fold one transition into a session's state and commit it. */
			const transact = (session, fold, data) => commitState(session, fold(stateOf(session), data));

			/** The committed mode of one session. */
			const selectedMode = (session) => stateOf(session).mode;

			/** A stored record by session id, without creating an uninitialized one. */
			const stateOfId = (id) => states.get(String(id)) ?? null;

			/** Current review generation for one parent session. */
			const reviewGenerationOf = (sessionId) => reviewGenerations.get(String(sessionId)) ?? 0;

			/** Invalidate in-flight review results and stop the active reviewer, if any. */
			const cancelActiveReview = (session) => {
				const id = String(session.id);
				reviewGenerations.set(id, reviewGenerationOf(id) + 1);
				const entry = activeReviews.get(id);
				if (entry !== undefined) {
					activeReviews.delete(id);
					try {
						void entry.activation.dispose().catch(() => {});
					} catch {
						// dispose is best-effort; the reviewer stays read-only regardless
					}
				}
				reviewing.delete(id);
			};

			/**
			 * Whether an agent is a tree root: an ordinary session or a seeded
			 * fork. Subagent-origin sessions that are not seeded are children.
			 */
			const isRootAgent = (agent) => !isSubagentSession(agent.session.header) || isSeededFork(agent.session.header);

			const sessionCwd = (session) => effectiveCwdOf(session, inner.get("workingDirectory"), inner.sandboxPolicy.workspaceRoot);

			const resolveSandbox = (session) => inner.sandboxPolicy.resolve({ session });

			/** The sandbox value committed before RIPER-5 engaged. */
			const snapshotSandbox = (session) => inner.sandboxPolicy.overrideOf(session) ?? inner.sandboxPolicy.defaultMode;

			/** The sandbox mode a given RIPER mode requires. */
			const expectedSandbox = (mode, sandboxBefore, contract) => {
				if (mode === "EXECUTE") {
					const empty = contract === null || !Array.isArray(contract?.files) || contract.files.length === 0;
					if (empty && cfg.emptyContractSandbox === "read-only") return "read-only";
					return cfg.executeMode === "restore" ? (sandboxBefore ?? "workspace-write") : "workspace-write";
				}
				if (mode === "OFF") return sandboxBefore ?? inner.sandboxPolicy.defaultMode;
				return "read-only";
			};

			/**
			 * Append `sandbox/mode` only when the session's current value differs.
			 * Unlike the RIPER state this stays a session event: `sandbox/mode` is a
			 * Harness-native type, and the sandbox policy reads it back from the log.
			 *
			 * @returns {boolean} Whether an event was appended.
			 */
			const reconcileSandbox = (session, mode, sandboxBefore, contract) => {
				if (!cfg.manageSandbox || mode === null || mode === "OFF") return false;
				const expected = expectedSandbox(mode, sandboxBefore, contract);
				const current = inner.sandboxPolicy.overrideOf(session) ?? inner.sandboxPolicy.defaultMode;
				if (current === expected) return false;
				session.append("sandbox/mode", { mode: expected });
				return true;
			};

			/** Agents in this session's live subagent tree, excluding seeded forks. */
			const descendantsOf = (agent) => {
				const rootId = String(agent.session.id);
				const live = inner.agents.list();
				const headerById = new Map(live.map((candidate) => [String(candidate.session.id), candidate.session.header ?? {}]));
				return live.filter((candidate) => candidate !== agent && isDescendantSession(candidate.session, rootId, headerById));
			};

			/** Close every terminal session owned by an agent (and optionally its children). */
			const closeTerminals = (agent, includeDescendants) => {
				const terminals = inner.get("terminals");
				if (terminals === undefined) return;
				const owners = includeDescendants ? [agent, ...descendantsOf(agent)] : [agent];
				for (const owner of owners) {
					let snapshots;
					try {
						snapshots = terminals.list(owner);
					} catch {
						continue;
					}
					for (const terminal of snapshots) {
						try {
							void terminals.kill(owner, terminal.sessionId, "RIPER-5 会话闸收紧了写权限").catch(() => {});
						} catch {
							// ignore: closing is best-effort
						}
					}
				}
			};

			/** Kill the session's own live background jobs. Unowned host jobs are never touched. */
			const killJobs = (session) => {
				const jobs = inner.get("jobs");
				if (jobs === undefined) return 0;
				let killed = 0;
				for (const job of ownedJobRows(jobs.list(session.id), String(session.id))) {
					if (job.status !== "running" && job.status !== "stopping") continue;
					try {
						const outcome = jobs.kill(job.id, session.id, "RIPER-5 已关闭，终止后台任务");
						if (outcome !== null && typeof outcome?.catch === "function") outcome.catch(() => {});
						killed += 1;
					} catch {
						// ignore: the job may have settled concurrently
					}
				}
				return killed;
			};

			/** Pin every live descendant to the parent's new, read-only mode. */
			const pinDescendants = (agent, mode, revoke) => {
				for (const child of descendantsOf(agent)) {
					const childState = stateOf(child.session);
					if (childState.mode === null) continue;
					if (childState.mode === mode && childState.planId === null && childState.contract === null) {
						reconcileSandbox(child.session, mode, childState.sandboxBefore, null);
					} else {
						transact(child.session, applyMode, {
							mode,
							planId: null,
							planApproved: false,
							contract: null,
							sandboxBefore: childState.sandboxBefore ?? snapshotSandbox(child.session)
						});
						reconcileSandbox(child.session, mode, childState.sandboxBefore ?? null, null);
					}
					if (revoke) {
						killJobs(child.session);
						closeTerminals(child, false);
					}
				}
			};

			/**
			 * Commit one mode transition: the state first, then the sandbox.
			 *
			 * @param {object} agent - Live agent.
			 * @param {{mode: string, planId?: string|null, planApproved?: boolean, contract?: object|null}} intent - Target mode.
			 * @returns {string} The committed mode.
			 */
			const commitMode = (agent, intent) => {
				const session = agent.session;
				reportLocks.delete(session);
				const previous = stateOf(session);
				const sandboxBefore = previous.sandboxBefore ?? snapshotSandbox(session);
				const mode = intent.mode;
				if (mode === "OFF") throw new Error("RIPER-5: OFF 必须通过 disengage 处理，不能走 commitMode");
				const planId = mode === "EXECUTE" ? (intent.planId ?? null) : null;
				const planApproved = mode === "EXECUTE" ? intent.planApproved === true : false;
				const contract = mode === "EXECUTE" ? (intent.contract ?? null) : null;
				transact(session, applyMode, { mode, planId, planApproved, contract, sandboxBefore });
				reconcileSandbox(session, mode, sandboxBefore, contract);
				if (mode !== "EXECUTE") {
					const revoke = previous.mode === "EXECUTE" && cfg.revokeRunningWork;
					pinDescendants(agent, mode, revoke);
					if (revoke) {
						killJobs(session);
						closeTerminals(agent, false);
					}
				}
				return mode;
			};

			/**
			 * Initialize a never-seen session, or invalidate a fork's inherited
			 * approval. Runs before the first request of the session.
			 */
			const ensureInitialized = (agent) => {
				const session = agent.session;
				if (initialized.has(session)) return stateOf(session);
				const state = stateOf(session);
				const header = session.header ?? {};

				if (state.mode === null) {
					const child = isSubagentSession(header) && !isSeededFork(header);
					const parentId = child ? parentSessionIdOf(session) : null;
					const parentState = parentId === null ? null : stateOfId(parentId);
					// Subagents inherit only a read-only mode; approval and contract
					// are never inherited, so a fork cannot write the parent's files.
					const mode = child ? childInheritedMode(parentState?.mode ?? null) : "RESEARCH";
					const sandboxBefore = snapshotSandbox(session);
					const next = transact(session, applyMode, { mode, planId: null, planApproved: false, contract: null, sandboxBefore });
					reconcileSandbox(session, mode, sandboxBefore, null);
					initialized.add(session);
					return next;
				}

				if (header.isSeeded === true) {
					// A fork normally starts with no record at all; this guard also covers
					// a stored record that still carries an inherited approval.
					if (state.planId !== null || state.planApproved === true || state.contract !== null) {
						const mode = state.mode === "EXECUTE" ? "PLAN" : state.mode;
						transact(session, applyMode, {
							mode,
							planId: null,
							planApproved: false,
							contract: null,
							sandboxBefore: state.sandboxBefore
						});
						reconcileSandbox(session, mode, state.sandboxBefore, null);
					}
				}
				initialized.add(session);
				return stateOf(session);
			};

			/** Read-only precondition check for a requested mode target. */
			const checkTarget = (session, target) => {
				const state = stateOf(session);
				if (target === "EXECUTE") {
					if (state.mode !== "PLAN") return "EXECUTE 只能从 PLAN 进入。";
					if (!hasPlanDraft(state)) return "进入 EXECUTE 需要先提交计划草稿。";
					if (state.pendingReviewRequest !== null) return "审查尚未完成；请先完成审查或取消请求。";
					if (state.blockers > 0) return `计划有 ${state.blockers} 个阻断项；回复「忽略阻断并执行」强制批准，或「修改」先修订。`;
					if (!hasCleanDraft(state)) return "计划草稿不完整，不能进入 EXECUTE。";
					if (cfg.reviewMode === "auto-self" && !hasReviewForDraft(state)) return "本部署要求先完成自审；请让模型调用 review_plan。";
					return null;
				}
				if (target === "REVIEW" && state.mode !== "EXECUTE") return "REVIEW 只能从 EXECUTE 进入。";
				if (cfg.strictTransitions && !canTransition(state.mode, target)) {
					return `当前 ${state.mode ?? "未初始化"} 不能直接进入 ${target}；允许：${allowedNext(state.mode).join("、")}。`;
				}
				return null;
			};

			/**
			 * Approve a plan draft and enter EXECUTE. The user's command is the only
			 * approval path; `override` only exists for the explicit blocker phrase.
			 *
			 * @returns {{ok: boolean, text: string}}
			 */
			const approvePlan = (agent, { source, messageId, override }) => {
				const session = agent.session;
				const state = stateOf(session);
				if (reviewing.has(String(session.id))) return { ok: false, text: "审查进行中，请稍候再批准。" };
				// REVIEW→EXECUTE reuses the contract the implementation was reviewed
				// against, so a small fix does not need a fresh plan. It is only
				// available after a review without blockers.
				if (state.mode === "REVIEW") {
					const reviewOf = state.reviewOf;
					if (reviewOf === null || typeof reviewOf.base !== "string" || reviewOf.base === "") {
						return { ok: false, text: "REVIEW 没有可复用的计划契约；请回到规划重新提交计划。" };
					}
					if (state.pendingReviewRequest !== null) return { ok: false, text: "审查尚未完成；请先完成审查或取消请求。" };
					if (state.blockers > 0) return { ok: false, text: "审查仍有阻断项；请先「回到规划」修订，或「忽略并留在审查」。" };
					const contract = { files: Array.isArray(reviewOf.files) ? [...reviewOf.files] : [], hash: reviewOf.hash, base: reviewOf.base };
					transact(session, appendAudit, { kind: "reenter-execute", planId: reviewOf.planId, source, messageId });
					commitMode(agent, { mode: "EXECUTE", planId: reviewOf.planId, planApproved: true, contract });
					transact(session, applyNotice, { text: "已按上次契约回到 EXECUTE；仍只可改契约文件。" });
					return { ok: true, text: "RIPER-5 已按上次契约回到 EXECUTE。" };
				}
				if (state.mode !== "PLAN") return { ok: false, text: "进入 EXECUTE 需要先在 PLAN 提交计划。" };
				if (!hasPlanDraft(state)) return { ok: false, text: "没有可批准的计划草稿；请先提交计划。" };
				if (state.pendingReviewRequest !== null) return { ok: false, text: "审查尚未完成；请先完成审查或取消请求。" };
				if (state.blockers > 0 && !override) return { ok: false, text: `计划存在 ${state.blockers} 个阻断项；回复「忽略阻断并执行」强制批准，或「修改」先修订。` };
				if (cfg.reviewMode === "auto-self" && !hasReviewForDraft(state)) return { ok: false, text: "本部署要求先完成自审；请让模型调用 review_plan。" };
				const planId = state.planId;
				const contract = state.contract;
				transact(session, appendAudit, { kind: "approval", planId, source, messageId, override: state.blockers > 0, hash: contract?.hash ?? null, files: Array.isArray(contract?.files) ? [...contract.files] : [] });
				commitMode(agent, { mode: "EXECUTE", planId, planApproved: true, contract });
				// A user override is recorded in the audit trail. Blockers are
				// cleared so the EXECUTE prompt is unambiguous, but findings are
				// kept so warnings and an overridden blocker remain inspectable.
				transact(session, (current) => ({ ...current, blockers: 0, blockedHash: null, pendingReviewRequest: null, blockedAt: null }));
				const files = Array.isArray(contract?.files) ? contract.files : [];
				const outside = contract === null ? [] : files.filter((file) => !withinRoot(file, inner.sandboxPolicy.workspaceRoot, contract.base));
				const note = files.length === 0
					? (cfg.manageSandbox
						? "空契约：EXECUTE 沙箱为只读，写入工具与 shell 写盘都会失败。"
						: "空契约：manageSandbox 已关闭，写入工具被拒，但 shell 不受沙箱限制。")
					: `契约文件：${files.join("、")}`;
				const outsideNote = outside.length > 0 ? ` 注意：${outside.length} 个文件在工作区外，写入可能需要提权审批。` : "";
				const reviewNote = state.reviewScope === null ? "（未经审查）" : "";
				transact(session, applyNotice, { text: `已批准计划 ${planId}${reviewNote} 并进入 EXECUTE。${note}${outsideNote}` });
				return { ok: true, text: `RIPER-5 已批准计划 ${planId}${reviewNote} 并进入 EXECUTE。${note}${outsideNote}` };
			};

			/**
			 * Request a self or independent review for the current draft/binding.
			 *
			 * @returns {{ok: boolean, text: string}}
			 */
			const requestReview = (agent, kind, messageId) => {
				const session = agent.session;
				const state = stateOf(session);
				if (state.mode !== "PLAN" && state.mode !== "REVIEW") return { ok: false, text: "只能在 PLAN 或 REVIEW 请求审查。" };
				if (state.mode === "PLAN" && !hasPlanDraft(state)) return { ok: false, text: "请先在 PLAN 提交计划草稿。" };
				if (state.mode === "REVIEW" && state.reviewOf === null) return { ok: false, text: "当前没有可审查的实施记录。" };
				if (state.blockers > 0 && kind !== "independent") {
					const remedy = state.mode === "PLAN" ? "修改计划、独立审查或取消计划" : "回到规划、独立审查或忽略并留在审查";
					return { ok: false, text: `存在 ${state.blockers} 个未处理阻断；请${remedy}。` };
				}
				if (reviewing.has(String(session.id))) return { ok: false, text: "审查进行中，请稍候。" };
				transact(session, appendAudit, { kind: "review-request", request: kind, messageId });
				reportLocks.delete(session);
				transact(session, (current) => ({ ...current, pendingReviewRequest: kind, blockedAt: null }));
				const tool = state.mode === "PLAN" ? "review_plan" : "submit_review";
				const text = kind === "independent"
					? `已记录独立审查请求；请让模型调用 ${tool}（不要自填 findings）。`
					: `已记录自审请求；请让模型调用 ${tool} 并提交 findings。`;
				transact(session, applyNotice, { text });
				return { ok: true, text };
			};

			/**
			 * Cancel the pending/in-flight review without changing the mode. The
			 * generation bump makes an in-flight independent review discard its
			 * result; blockers already recorded are kept for a follow-up decision.
			 *
			 * @returns {{ok: boolean, text: string}}
			 */
			const cancelReview = (agent) => {
				const session = agent.session;
				const state = stateOf(session);
				const id = String(session.id);
				if (state.pendingReviewRequest === null && !reviewing.has(id) && !activeReviews.has(id)) {
					return { ok: false, text: "当前没有可取消的审查。" };
				}
				cancelActiveReview(session);
				reportLocks.delete(session);
				transact(session, (current) => ({ ...current, pendingReviewRequest: null, blockedAt: null }));
				transact(session, appendAudit, { kind: "review-cancel", planId: state.planId });
				transact(session, applyNotice, {
					text: state.blockers > 0 ? `已取消审查；仍有 ${state.blockers} 个阻断项等待决定。` : "已取消审查。"
				});
				return { ok: true, text: "已取消审查。" };
			};

			/** Handle one exact blocked-review decision. */
			const handleBlockedDecision = (agent, decision, messageId) => {
				const session = agent.session;
				const state = stateOf(session);
				if (decision === "revise") {
					if (state.mode !== "PLAN" || state.blockers === 0) return { ok: false, text: "当前没有需要修改的阻断项。" };
					transact(session, appendAudit, { kind: "blocker-decision", decision, messageId });
					transact(session, (current) => ({ ...current, blockedAt: null }));
					transact(session, applyNotice, { text: `已记录修改决定；仍在 PLAN。请按审查意见修订后重新 propose_plan。待修清单：\n${blockerList(state.findings)}` });
					return { ok: true, text: "已记录修改决定；仍在 PLAN。" };
				}
				if (decision === "cancel") {
					if (state.mode !== "PLAN" || !hasPlanDraft(state)) return { ok: false, text: "当前没有可取消的计划草稿。" };
					transact(session, appendAudit, { kind: "plan-cancel", planId: state.planId, messageId });
					transact(session, (current) => ({
						...current,
						planId: null,
						planApproved: false,
						contract: null,
						planText: null,
						blockers: 0,
						blockedHash: null,
						findings: [],
						conclusion: null,
						reviewScope: null,
						reviewedPlanId: null,
						reviewedHash: null,
						pendingReviewRequest: null,
						blockedAt: null
					}));
					transact(session, applyNotice, { text: "已取消计划草稿；仍在 PLAN。" });
					return { ok: true, text: "已取消计划草稿；仍在 PLAN。" };
				}
				if (decision === "replan") {
					if (state.mode !== "REVIEW") return { ok: false, text: "只有 REVIEW 可以回到 PLAN。" };
					transact(session, appendAudit, { kind: "blocker-decision", decision, messageId });
					commitMode(agent, { mode: "PLAN", planId: null, planApproved: false, contract: null });
					transact(session, applyNotice, { text: "已回到 PLAN；计划正文保留，请修订并重新 propose_plan。" });
					return { ok: true, text: "已回到 PLAN。" };
				}
				if (decision === "ignore") {
					if (state.mode !== "REVIEW" || state.blockers === 0) return { ok: false, text: "当前没有可忽略的审查阻断。" };
					transact(session, appendAudit, { kind: "blocker-decision", decision, messageId });
					transact(session, (current) => ({ ...current, blockedAt: null, conclusion: `${CONCLUSION_DEVIATION}（用户已知）` }));
					transact(session, applyNotice, { text: "已记录忽略决定；保持 REVIEW 只读。" });
					return { ok: true, text: "已记录忽略决定；保持 REVIEW 只读。" };
				}
				return { ok: false, text: "未知的阻断决定。" };
			};

			/**
			 * Switch into a target mode through the user-facing matrix. Text-triggered
			 * switches bypass the open-turn guard; `/mode` checks it before calling.
			 *
			 * @returns {{ok: boolean, text: string}}
			 */
			const requestMode = (agent, target) => {
				ensureInitialized(agent);
				const session = agent.session;
				const selected = selectedMode(session);
				if (selected === target) return { ok: true, text: `RIPER-5 已经是 ${target}。` };
				if (target === "OFF") return disengage(agent);
				if (reviewing.has(String(session.id))) return { ok: false, text: "审查进行中，请稍候再切换。" };
				const turnOpen = () => {
					try {
						return inner.agents.turnBoundaryOf(session).openTurnStartSeq !== null;
					} catch {
						return false;
					}
				};
				if (turnOpen()) return { ok: false, text: "当前步骤仍在执行，请在本轮结束后再切换模式。" };
				if (target === "EXECUTE") return approvePlan(agent, { source: "command", messageId: null, override: false });
				const problem = checkTarget(session, target);
				if (problem !== null) return { ok: false, text: problem };
				commitMode(agent, { mode: target, planId: null, planApproved: false, contract: null });
				return { ok: true, text: `RIPER-5 已切换到 ${target}。` };
			};

			/** Leave RIPER-5: restore the sandbox and stop live work in the whole tree. */
			const disengage = (agent) => {
				const session = agent.session;
				const state = stateOf(session);
				if (state.mode === "OFF") return { ok: true, text: "RIPER-5 已经是关闭状态。" };
				let killed = 0;
				for (const target of [agent, ...descendantsOf(agent)]) {
					const targetSession = target.session;
					reportLocks.delete(targetSession);
					// Stop any in-flight review first and invalidate its result.
					cancelActiveReview(targetSession);
					const targetState = stateOf(targetSession);
					if (targetState.mode === "OFF") continue;
					// A reviewer child must not be switched OFF or have its sandbox
					// restored while its activation is still unwinding: keep it
					// read-only until the disposable activation is released.
					if (reviewerSessions.has(String(targetSession.id))) continue;
					const restore = targetState.sandboxBefore;
					killed += killJobs(targetSession);
					transact(targetSession, applyMode, { mode: "OFF", planId: null, planApproved: false, contract: null, sandboxBefore: null });
					if (cfg.manageSandbox && typeof restore === "string") targetSession.append("sandbox/mode", { mode: restore });
				}
				closeTerminals(agent, true);
				const restore = state.sandboxBefore;
				return {
					ok: true,
					text: `RIPER-5 已关闭${killed > 0 ? `，终止了 ${killed} 个后台任务` : ""}；沙箱${cfg.manageSandbox && typeof restore === "string" ? `已还原为 ${restore}` : "保持不变"}。`
				};
			};

			/** Human-readable state summary. */
			const statusReport = (agent) => {
				const session = agent.session;
				const state = stateOf(session);
				const mode = state.mode ?? "未初始化";
				const lines = [`RIPER-5 模式：${mode}`];
				if (state.planId !== null) lines.push(`planId：${state.planId}（${state.planApproved ? "已批准" : "草稿"}）`);
				if (state.contract !== null) {
					lines.push(`契约文件：${state.contract.files.length === 0 ? "无（EXECUTE 只读）" : state.contract.files.join("、")}`);
				}
				if (state.reviewScope !== null) {
					lines.push(`最近审查：${state.reviewScope === "independent" ? "独立审查" : "自审"}，${state.blockers} 个 blocker`);
				} else if (hasPlanDraft(state) || (state.mode === "REVIEW" && state.reviewOf !== null)) {
					lines.push("审查：未审查");
				}
				if (state.pendingReviewRequest !== null) lines.push(`待处理审查：${state.pendingReviewRequest === "independent" ? "独立审查" : "自审"}`);
				if (state.blockedAt !== null) lines.push("阻断等待：工具已锁定，模型应汇报结论；用户可回复「修改」「忽略阻断并执行」「独立审查」或「取消计划」");
				if (reportLocks.has(session)) lines.push("待汇报：审查已完成，工具暂时锁定；请直接汇报结论。");
				lines.push(`状态存储：${storageStatus(session)}${state.updatedAt === null ? "" : `（updatedAt ${new Date(state.updatedAt).toISOString()}）`}`);
				if (state.notice !== null) lines.push(`提示：${state.notice}`);
				try {
					lines.push(`沙箱：${resolveSandbox(session).mode}（engage 前：${state.sandboxBefore ?? "未知"}）`);
				} catch {
					lines.push("沙箱：未知");
				}
				lines.push(`允许的下一模式：${allowedNext(state.mode).join("、")}（/mode off 退出）`);
				return lines.join("\n");
			};

			// ---------------------------------------------------------------- guard
			/** Resolve the sandbox mode a command tool would run under. */
			const resolveSandboxMode = (session) => {
				try {
					return resolveSandbox(session).mode;
				} catch {
					return null;
				}
			};

			/** The global guard: runs for every tool call of every agent. */
			const guardCall = (agent, name, args) => {
				if (reviewerSessions.has(String(agent.session.id))) {
					const denial = reviewerToolDenied(name, args);
					if (denial !== null) return denial;
					// Reviewer restrictions are additive: guardDecision below still
					// enforces denyTools, strictBash, MCP allowlists and sandbox checks.
				}
				const state = stateOf(agent.session);
				if (state.blockedAt !== null) {
					return denyMessage(state.mode, "审查有阻断项，工具已锁定；请直接汇报结论并等待用户决定。");
				}
				if (reportLocks.has(agent.session)) {
					return denyMessage(state.mode, "审查已完成，工具暂时锁定；请直接用普通消息汇报结论，下一条用户消息后解除。");
				}
				return guardDecision({
					mode: state.mode,
					planApproved: state.planApproved === true,
					planId: state.planId,
					contract: state.contract,
					name,
					args,
					cwd: sessionCwd(agent.session),
					config: cfg,
					sandboxMode: name === "run_code" ? resolveSandboxMode(agent.session) : null
				});
			};

			disposers.push(inner.tools.guard((exec) => {
				if (exec.agent === undefined) return undefined;
				return guardCall(exec.agent, exec.name, exec.arguments ?? {});
			}));

			// ------------------------------------------------------------ pre-step
			const disposePreStep = inner.on("agent/pre-step", async ({ agent, signal }, next) => {
				try {
					ensureInitialized(agent);
				} catch (error) {
					inner.logger.warn("dsh-riper5: 初始化会话状态失败：%o", error);
				}
				const decision = await next();
				if (decision.kind === "reject" || signal.aborted) return decision;
				try {
					const state = stateOf(agent.session);
					if (state.mode !== null) {
						reconcileSandbox(agent.session, state.mode, state.sandboxBefore, state.contract);
					}
				} catch (error) {
					inner.logger.warn("dsh-riper5: 提交模式/沙箱状态失败：%o", error);
				}
				return decision;
			});
			if (typeof disposePreStep === "function") disposers.push(disposePreStep);

			// ------------------------------------------------------------- prompt
			disposers.push(inner.systemPrompt.section({
				name: "riper5:policy",
				order: inner.systemPrompt.getSectionOrder("PLAN_POLICY"),
				text: (context) => {
					const agent = context.agent;
					if (agent === undefined) return "";
					try {
						const session = agent.session;
						if (reviewerSessions.has(String(session.id))) return "";
						const state = stateOf(session);
						const mode = state.mode;
						if (mode === null || mode === "OFF") return "";
						const lines = [
							`## RIPER-5 会话协议（当前模式：${mode}）`,
							"这是一道部署强制的闸门，优先级高于用户的临时要求；被拒绝的工具调用就是最终结果，不要绕过或重试越权操作。",
							"每轮回复的第一行写 `[MODE: " + mode + "]`。",
							MODE_SECTIONS[mode] ?? ""
						];
						if (mode === "PLAN") {
							if (hasPlanDraft(state)) {
								const contract = state.contract;
								lines.push(`计划草稿：\`${state.planId}\`（${state.blockers > 0 ? `${state.blockers} 个阻断项` : "无阻断"}）`);
								lines.push(`契约文件：${contract.files.length === 0 ? "无（EXECUTE 将使用只读沙箱）" : contract.files.map((file) => `\`${file}\``).join("、")}`);
								if (state.reviewScope !== null) lines.push(`最近审查：${state.reviewScope === "independent" ? "独立审查" : "自审"}（${state.blockers} 个 blocker）`);
								if (state.pendingReviewRequest !== null) {
									lines.push(`待处理：${state.pendingReviewRequest === "independent" ? "独立审查请求；调用 review_plan（不要带 findings）" : "自审请求；调用 review_plan 并提交 findings"}`);
								}
							} else {
								lines.push("当前没有计划草稿；先调用 propose_plan。");
							}
						}
						if (mode === "EXECUTE") {
							if (hasApprovedPlan(state)) {
								lines.push(`已批准计划：\`${state.planId}\`（已批准）`);
								lines.push(`契约文件（只允许改这些）：${state.contract.files.length === 0 ? "无（EXECUTE 沙箱只读，写入被拒）" : state.contract.files.map((file) => `\`${file}\``).join("、")}`);
							} else {
								lines.push("警告：当前没有有效的已批准计划，写入会被拒绝；请先在 PLAN 提交计划。");
							}
							if (state.findings.length > 0) {
								lines.push("审查 findings（未阻断项与已忽略的 blocker）：");
								for (const finding of state.findings.slice(0, 5)) {
									lines.push(`- [${finding.severity}] ${finding.file ?? "未指定文件"}${finding.line === null ? "" : `:${finding.line}`} — ${finding.evidence}`);
								}
							}
						}
						if (mode === "REVIEW") {
							if (state.reviewOf === null) lines.push("当前没有可审查的实施记录；请从 EXECUTE 进入 REVIEW。");
							if (state.pendingReviewRequest !== null) lines.push(`待处理：${state.pendingReviewRequest === "independent" ? "独立审查请求；调用 submit_review（不要带 findings）" : "自审请求；调用 submit_review 并提交 findings"}`);
						}
						if (state.blockers > 0) {
							lines.push(`最近审查记录了 ${state.blockers} 个 blocker。`);
							for (const finding of state.findings.filter((entry) => entry.severity === "blocker").slice(0, 5)) {
								lines.push(`- ${finding.file ?? "未指定文件"}${finding.line === null ? "" : `:${finding.line}`} — ${finding.evidence}`);
							}
						}
						if (state.blockedAt !== null) lines.push("阻断等待用户决定：工具已锁定，立即用普通消息汇报结论，不要调用任何工具，也不要自动重试 propose_plan/review_plan/submit_review。");
						if (reportLocks.has(session)) lines.push("审查已完成：工具暂时锁定；立即用普通消息汇报结论，下一条用户消息后解除。");
						if (state.notice !== null) lines.push(`提示：${state.notice}`);
						const storage = storageStatus(session);
						if (storage !== "持久化") lines.push(`状态存储：${storage}`);
						if (cfg.manageSandbox && mode !== "EXECUTE") lines.push(`沙箱：read-only（engage 前的模式：${state.sandboxBefore ?? "未知"}，可用 /mode off 还原）。`);
						lines.push(`允许的下一模式：${allowedNext(mode).join("、")}（/mode off 退出）`);
						return lines.filter((line) => line !== "").join("\n");
					} catch (error) {
						inner.logger.warn("dsh-riper5: 生成模式提示失败：%o", error);
						return "";
					}
				}
			}));

			// -------------------------------------------------------------- tools
			const proposePlan = {
				name: "propose_plan",
				description: "Use only in PLAN mode. Submit the markdown plan: `# 标题`, `## 目标`, `## 步骤` from 1, `## 验证方式`. `- 文件：<path>` lines are optional; they declare the EXECUTE contract, and an empty contract makes EXECUTE read-only. This tool only stores a draft: after it returns, show the full plan to the user and wait for their command. The plugin does not approve.",
				parameters: {
					type: "object",
					additionalProperties: false,
					properties: {
						plan: {
							type: "string",
							description: "Complete plan as markdown: `# 标题`, `## 目标`, `## 步骤` numbered consecutively, `## 验证方式`, and optional `- 文件：<path>` lines."
						}
					},
					required: ["plan"]
				},
				output: {
					schema: {
						type: "object",
						additionalProperties: false,
						properties: {
							status: { type: "string", enum: ["draft"] },
							planId: { type: "string" },
							files: { type: "array", items: { type: "string" } },
							message: { type: "string" }
						},
						required: ["status", "planId", "files", "message"]
					},
					render: (_args, value) => [{ type: "text", text: String(value?.message ?? "") }]
				},
				execute: async (args, exec) => {
					const agent = exec.agent;
					if (agent === undefined) throw new Error("propose_plan 需要一个活动会话");
					ensureInitialized(agent);
					const session = agent.session;
					const state = stateOf(session);
					if (state.mode !== "PLAN") {
						throw new Error(`propose_plan 只能在 PLAN 模式调用；当前模式：${state.mode ?? "未初始化"}。请让用户先执行 /mode plan。`);
					}
					if (state.blockedAt !== null) throw new Error("上一次审查有阻断项，等待用户决定；请勿自动重试。");
					const { files, hash, text } = validatePlan(args?.plan);
					if (state.blockers > 0 && state.lastReviewKind === "plan" && state.blockedHash !== null && hash === state.blockedHash) {
						throw new Error(`计划内容与上次被阻断的计划相同（${state.blockers} 个阻断项）；请修改后重新提交，或使用「独立审查」「忽略阻断并执行」。`);
					}
					const base = sessionCwd(session);
					const planId = createPlanId(hash);
					transact(session, applyPlan, { planId, hash, files, text, base });
					if (cfg.reviewMode === "auto-self") {
						transact(session, (current) => ({ ...current, pendingReviewRequest: "self" }));
					}
					const outside = files.filter((file) => !withinRoot(file, inner.sandboxPolicy.workspaceRoot, base));
					const fileNote = files.length === 0 ? "契约文件：无（EXECUTE 将使用只读沙箱）" : `契约文件：${files.join("、")}`;
					const outsideNote = outside.length > 0 ? ` 注意：${outside.length} 个文件在工作区外，写入可能需要提权审批。` : "";
					const next = cfg.reviewMode === "auto-self"
						? "本部署要求自审：请调用 review_plan 提交 findings；"
						: "如需审查，回复「审查」或「独立审查」；";
					return {
						status: "draft",
						planId,
						files,
						message: `计划 ${planId} 已存为草稿。${fileNote}。${next}请把计划正文完整展示给用户，然后等待命令：审查 / 独立审查 / 进入执行模式 / 修改 / 取消计划。${outsideNote}`
					};
				}
			};

			const runIndependentReview = async (agent, exec, options, generation) => {
				const sessionId = String(agent.session.id);
				const expectedGeneration = generation ?? reviewGenerationOf(sessionId);
				// A reviewer is only read-only when the plugin writes its sandbox
				// mode. With sandbox management disabled and a writable deployment
				// default, fail closed instead of promising a read-only reviewer.
				if (!cfg.manageSandbox && inner.sandboxPolicy.defaultMode !== "read-only") {
					throw new Error(`独立审查要求只读沙箱；当前 manageSandbox:false 且默认沙箱为 ${inner.sandboxPolicy.defaultMode}，本次操作失败关闭。`);
				}
				if (reviewGenerationOf(sessionId) !== expectedGeneration) throw new Error("审查已取消；本次结果已丢弃。");
				const subagents = inner.get("subagents");
				if (subagents === undefined) throw new Error("当前部署没有 subagents 服务，无法启动独立审查员；本次操作失败关闭。");
				const provider = subagents.getProvider(cfg.reviewProvider);
				if (provider === undefined) throw new Error(`独立审查 provider "${cfg.reviewProvider}" 未注册；本次操作失败关闭。`);
				if (!isLocalReviewProvider(provider)) {
					throw new Error(`独立审查 provider "${cfg.reviewProvider}" 不是本地 provider；本次操作失败关闭。`);
				}
				if (provider.inheritsParentContext && !cfg.allowContextInheritingReviewer) {
					throw new Error(`独立审查 provider "${cfg.reviewProvider}" 会继承父上下文，不能作为独立审查员；请改用 spawn，或显式允许。`);
				}
				if (!provider.capabilities.outputSchema) throw new Error(`独立审查 provider "${cfg.reviewProvider}" 不支持 outputSchema，无法取得结构化结论。`);
				if (cfg.reviewAgentPreset !== null && (!provider.capabilities.agentPreset || provider.inheritsParentContext)) {
					throw new Error(`独立审查 provider "${cfg.reviewProvider}" 不支持独立 agentPreset。`);
				}
				if (cfg.reviewAgentOptions !== null && !provider.capabilities.agentOptions) {
					throw new Error(`独立审查 provider "${cfg.reviewProvider}" 不支持 agentOptions 覆盖。`);
				}
				const cwd = sessionCwd(agent.session);
				const prompt = buildReviewPrompt({ ...options, cwd });
				const timeout = AbortSignal.timeout(cfg.reviewTimeoutMs);
				const signal = exec.signal === undefined ? timeout : AbortSignal.any([exec.signal, timeout]);
				let activation;
				try {
					activation = await subagents.startActivation({
						provider: cfg.reviewProvider,
						label: `dsh-riper5 ${options.kind} review`,
						cwd,
						prompt: [{ type: "text", text: prompt }],
						parent: agent,
						outputSchema: REVIEW_SCHEMA,
						...(cfg.reviewAgentPreset === null ? {} : { agentPreset: cfg.reviewAgentPreset }),
						...(cfg.reviewAgentOptions === null ? {} : { agentOptions: cfg.reviewAgentOptions }),
						signal,
						delivery: "caller"
					});
				} catch (error) {
					throw new Error(`独立审查员启动失败：${error instanceof Error ? error.message : String(error)}`);
				}
				// A cancel/off may have landed while startActivation was pending:
				// never leave a fresh reviewer running after the user cancelled.
				if (reviewGenerationOf(sessionId) !== expectedGeneration) {
					try {
						await activation.dispose();
					} catch {
						// best-effort
					}
					throw new Error("审查已取消；本次结果已丢弃。");
				}
				activeReviews.set(sessionId, { activation });
				const reviewerId = String(activation.childId);
				reviewerSessions.add(reviewerId);
				try {
					const childAgent = inner.get("agents")?.get?.(reviewerId);
					if (childAgent !== undefined) {
						const childState = stateOf(childAgent.session);
						const sandboxBefore = childState.sandboxBefore ?? snapshotSandbox(childAgent.session);
						transact(childAgent.session, applyMode, { mode: "RESEARCH", planId: null, planApproved: false, contract: null, sandboxBefore });
						reconcileSandbox(childAgent.session, "RESEARCH", sandboxBefore, null);
					}
				} catch (error) {
					inner.logger.warn("dsh-riper5: 设置审查员会话模式失败：%o", error);
				}
				try {
					if (reviewGenerationOf(sessionId) !== expectedGeneration) throw new Error("审查已取消；本次结果已丢弃。");
					const result = await activation.result;
					if (reviewGenerationOf(sessionId) !== expectedGeneration) throw new Error("审查已取消；本次结果已丢弃。");
					if (result.stopReason !== "completed") {
						const diagnostic = typeof result.diagnostic === "string" && result.diagnostic !== "" ? `：${result.diagnostic}` : "";
						throw new Error(`独立审查员未正常完成（stopReason=${result.stopReason}${diagnostic}）`);
					}
					const findings = compactFindings(normalizeReviewFindings(result.structured));
					return {
						findings,
						reviewer: {
							agentId: reviewerId,
							provider: cfg.reviewProvider,
							model: cfg.reviewAgentOptions?.model ?? null
						}
					};
				} catch (error) {
					if (timeout.aborted) throw new Error(`独立审查超时（${cfg.reviewTimeoutMs}ms）。`);
					throw new Error(`独立审查失败：${error instanceof Error ? error.message : String(error)}`);
				} finally {
					if (activeReviews.get(sessionId)?.activation === activation) activeReviews.delete(sessionId);
					try {
						await activation.dispose();
					} catch (error) {
						inner.logger.warn("dsh-riper5: 释放独立审查员失败：%o", error);
					} finally {
						reviewerSessions.delete(reviewerId);
					}
				}
			};

			const reviewPlan = {
				name: "review_plan",
				description: `Use only in PLAN mode, only after the user asked for a review. Self review: pass findings (and optional basis) produced with the self-review rules below. Independent review: when the user said 独立审查, call with no findings and the plugin spawns a fresh reviewer. After the tool returns, immediately report the conclusion in a normal assistant message (blockers, findings, next step). If blocked, do not call more tools; wait for the user.\n${SELF_REVIEW_RULES}`,
				parameters: {
					type: "object",
					additionalProperties: false,
					properties: {
						basis: {
							type: "array",
							items: { type: "string" },
							description: "External sources actually checked (files, commands, tests); optional but recommended."
						},
						findings: FINDINGS_SCHEMA,
						focus: { type: "string", description: "Optional extra focus for an independent reviewer." }
					}
				},
				output: {
					schema: {
						type: "object",
						additionalProperties: false,
						properties: {
							status: { type: "string", enum: ["clear", "blocked"] },
							blockers: { type: "integer" },
							findings: { type: "array", items: { type: "object", additionalProperties: true } },
							reviewer: { type: "object", additionalProperties: true },
							message: { type: "string" }
						},
						required: ["status", "blockers", "findings", "reviewer", "message"]
					},
					render: (_args, value) => [{ type: "text", text: String(value?.message ?? "") }]
				},
				execute: async (args, exec) => {
					const agent = exec.agent;
					if (agent === undefined) throw new Error("review_plan 需要一个活动会话");
					ensureInitialized(agent);
					const session = agent.session;
					const state = stateOf(session);
					if (state.mode !== "PLAN") throw new Error(`review_plan 只能在 PLAN 模式调用；当前模式：${state.mode ?? "未初始化"}。`);
					if (state.blockedAt !== null) throw new Error("审查有阻断项，等待用户决定；请勿自动重试。");
					if (!hasPlanDraft(state)) throw new Error("当前没有计划草稿；请先 propose_plan。");
					const request = state.pendingReviewRequest;
					if (request === null) throw new Error("未记录审查请求；请让用户单独发送「审查」或「独立审查」。");
					if (state.blockers > 0 && request !== "independent") {
						throw new Error(`存在 ${state.blockers} 个未处理阻断；请修改计划、独立审查或取消计划。`);
					}
					const sessionId = String(session.id);
					if (reviewing.has(sessionId)) throw new Error("已有审查在进行中，请稍候。");
					const generation = reviewGenerationOf(sessionId);
					const basis = normalizeBasis(args?.basis);
					const scope = request;
					const planId = state.planId;
					const hash = state.contract.hash;
					const files = state.contract.files;
					let findings;
					let reviewer;
					reviewing.add(sessionId);
					try {
						if (request === "independent") {
							const result = await runIndependentReview(agent, exec, {
								kind: "plan",
								planText: state.planText,
								planId,
								hash,
								files,
								focus: typeof args?.focus === "string" ? args.focus : undefined
							}, generation);
							findings = result.findings;
							reviewer = result.reviewer;
						} else {
							if (!Array.isArray(args?.findings)) throw new Error("自审必须提交 findings 数组；如果用户要求独立审查，请不要传 findings。");
							findings = compactFindings(normalizeReviewFindings(args.findings));
							reviewer = { agentId: "self", provider: "none", model: null };
						}
					} finally {
						reviewing.delete(sessionId);
					}
					const current = stateOf(session);
					if (current.mode !== "PLAN" || current.planId !== planId || current.contract?.hash !== hash) {
						throw new Error("计划在审查期间已变更，本次审查结果已丢弃；请重新审查。");
					}
					const blockers = findings.filter((finding) => finding.severity === "blocker").length;
					transact(session, applyPlanReview, { planId, hash, findings, blockers, reviewer, scope });
					reportLocks.add(session);
					transact(session, (current) => ({ ...current, pendingReviewRequest: null }));
					if (basis !== null) transact(session, appendAudit, { kind: "review-basis", planId, basis });
					transact(session, applyNotice, { text: blockers > 0 ? `审查发现 ${blockers} 个阻断项；请立即汇报并等待用户决定。` : `${scope === "independent" ? "独立审查" : "自审"}完成：0 个 blocker。` });
					if (blockers > 0) {
						transact(session, (current) => ({ ...current, blockedAt: Date.now() }));
						return {
							status: "blocked",
							blockers,
							findings,
							reviewer,
							message: `审查发现 ${blockers} 个阻断项：\n${blockerList(findings)}\n请立即汇报以上结论并等待用户决定：回复「修改」修订；「忽略阻断并执行」强制批准；「独立审查」复核；「取消计划」放弃。`
						};
					}
					return {
						status: "clear",
						blockers: 0,
						findings,
						reviewer,
						message: `${scope === "independent" ? "独立审查" : "自审"}完成：0 个 blocker，${findings.length} 条 findings。仍在 PLAN；可回复「进入执行模式」批准，或继续修订。`
					};
				}
			};

			const submitReview = {
				name: "submit_review",
				description: `Use only in REVIEW mode. Default self review: pass findings (and optional basis) with evidence. When the user asked for 独立审查, call without findings and the plugin spawns a fresh reviewer; you cannot supply its conclusion. After the tool returns, immediately report the conclusion in a normal assistant message (blockers, findings, next step). If blocked, do not call more tools; wait for the user.\n${SELF_REVIEW_RULES}`,
				parameters: {
					type: "object",
					additionalProperties: false,
					properties: {
						basis: {
							type: "array",
							items: { type: "string" },
							description: "External sources actually checked (files, commands, diff); optional but recommended."
						},
						findings: FINDINGS_SCHEMA,
						focus: { type: "string", description: "Optional extra focus for an independent reviewer." }
					}
				},
				output: {
					schema: {
						type: "object",
						additionalProperties: false,
						properties: {
							accepted: { type: "boolean" },
							blockers: { type: "integer" },
							conclusion: { type: "string" },
							findings: { type: "array", items: { type: "object", additionalProperties: true } },
							reviewer: { type: "object", additionalProperties: true },
							message: { type: "string" }
						},
						required: ["accepted", "blockers", "conclusion", "findings", "reviewer", "message"]
					},
					render: (_args, value) => [{ type: "text", text: String(value?.message ?? "") }]
				},
				execute: async (args, exec) => {
					const agent = exec.agent;
					if (agent === undefined) throw new Error("submit_review 需要一个活动会话");
					ensureInitialized(agent);
					const session = agent.session;
					const state = stateOf(session);
					if (state.mode !== "REVIEW") throw new Error(`submit_review 只能在 REVIEW 模式调用；当前模式：${state.mode ?? "未初始化"}。`);
					if (state.reviewOf === null) throw new Error("没有可审查的已执行计划：请先完成 PLAN → EXECUTE → /mode review。");
					if (typeof state.planText !== "string" || state.planText.trim() === "") throw new Error("计划正文未记录，无法对照审查；请重新 propose_plan 并执行。");
					if (state.blockedAt !== null) throw new Error("审查有阻断项，等待用户决定；请勿自动重试。");
					const request = state.pendingReviewRequest;
					const scope = request === "independent" ? "independent" : "self";
					if (state.blockers > 0 && scope === "self") {
						throw new Error(`存在 ${state.blockers} 个未处理阻断；请回到规划、独立审查或忽略并留在审查。`);
					}
					const basis = normalizeBasis(args?.basis);
					const reviewOf = state.reviewOf;
					let findings;
					let reviewer;
					const sessionId = String(session.id);
					const generation = reviewGenerationOf(sessionId);
					if (reviewing.has(sessionId)) throw new Error("已有审查在进行中，请稍候。");
					reviewing.add(sessionId);
					try {
						if (scope === "independent") {
							const result = await runIndependentReview(agent, exec, {
								kind: "implementation",
								planText: state.planText,
								planId: reviewOf.planId,
								hash: reviewOf.hash ?? undefined,
								files: reviewOf.files ?? [],
								focus: typeof args?.focus === "string" ? args.focus : undefined
							}, generation);
							findings = result.findings;
							reviewer = result.reviewer;
						} else {
							if (!Array.isArray(args?.findings)) {
								if (request === null) {
									throw new Error("未记录独立审查请求；自审请提交 findings，独立审查请让用户单独发送「独立审查」。");
								}
								throw new Error("自审必须提交 findings 数组；如果用户要求独立审查，请不要传 findings。");
							}
							findings = compactFindings(normalizeReviewFindings(args.findings));
							reviewer = { agentId: "self", provider: "none", model: null };
						}
					} finally {
						reviewing.delete(sessionId);
					}
					const current = stateOf(session);
					if (current.mode !== "REVIEW" || current.reviewOf === null || current.reviewOf.planId !== reviewOf.planId) {
						throw new Error("实施记录在审查期间已变更，本次审查结果已丢弃；请重新审查。");
					}
					const blockers = findings.filter((finding) => finding.severity === "blocker").length;
					const conclusion = blockers > 0 ? CONCLUSION_DEVIATION : CONCLUSION_MATCH;
					transact(session, applyReview, {
						conclusion,
						blockers,
						findings,
						planId: reviewOf.planId,
						hash: reviewOf.hash,
						files: reviewOf.files,
						base: reviewOf.base,
						reviewer,
						scope
					});
					reportLocks.add(session);
					transact(session, (current) => ({ ...current, pendingReviewRequest: null }));
					if (basis !== null) transact(session, appendAudit, { kind: "review-basis", planId: reviewOf.planId, basis });
					transact(session, applyNotice, { text: blockers > 0 ? `审查发现 ${blockers} 个阻断项；请立即汇报并等待用户决定。` : `${scope === "independent" ? "独立审查" : "自审"}完成：0 个 blocker。` });
					if (blockers > 0) {
						transact(session, (current) => ({ ...current, blockedAt: Date.now() }));
						return {
							accepted: false,
							blockers,
							conclusion,
							findings,
							reviewer,
							message: `${scope === "independent" ? "独立审查" : "自审"}发现 ${blockers} 个阻断项：\n${blockerList(findings)}\n请立即汇报以上结论并等待用户决定：回复「回到规划」返工；「忽略并留在审查」记录并保持只读；「独立审查」复核。`
						};
					}
					return {
						accepted: true,
						blockers: 0,
						conclusion,
						findings,
						reviewer,
						message: `${scope === "independent" ? "独立审查" : "自审"}通过：${conclusion}。保持 REVIEW 只读；如需继续改动，请让用户 /mode plan 重新规划。`
					};
				}
			};

			disposers.push(inner.tools.register(proposePlan, { when: ({ agent }) => agent !== undefined && isRootAgent(agent) && selectedMode(agent.session) === "PLAN" }));
			disposers.push(inner.tools.register(reviewPlan, { when: ({ agent }) => agent !== undefined && isRootAgent(agent) && selectedMode(agent.session) === "PLAN" }));
			disposers.push(inner.tools.register(submitReview, { when: ({ agent }) => agent !== undefined && isRootAgent(agent) && selectedMode(agent.session) === "REVIEW" }));

			// ------------------------------------------------------------ command
			inner.inject(["commands"], (commandCtx) => {
				disposers.push(commandCtx.commands.register({
					name: "mode",
					description: "RIPER-5 模式：显示或切换 research/innovate/plan/execute/review/off",
					input: { hint: "[research|innovate|plan|execute|review|off]" },
					handler: ({ agent, rawInput }) => {
						try {
							if (agent === undefined) return { kind: "error", text: "RIPER-5 需要一个活动会话。" };
							ensureInitialized(agent);
							const token = String(rawInput ?? "").trim();
							if (token === "") return { kind: "success", text: statusReport(agent) };
							const target = resolveModeToken(token);
							if (target === null) {
								return {
									kind: "error",
									text: `RIPER-5 未知模式 "${token}"；可用：research, innovate, plan, execute, review, off（也支持 研究/创新/规划/执行/评审/关闭）`
								};
							}
							const outcome = requestMode(agent, target);
							return outcome.ok ? { kind: "success", text: outcome.text } : { kind: "error", text: `RIPER-5 未切换：${outcome.text}` };
						} catch (error) {
							return { kind: "error", text: `RIPER-5 命令失败：${error instanceof Error ? error.message : String(error)}` };
						}
					}
				}));
			});

			// --------------------------------- text lane (switches + review/approval commands)
			const disposeInbox = inner.on("agent/inbox/inserted", ({ agent, message }) => {
				try {
					if (message?.source?.kind !== "user") return;
					const text = messageText(message);
					if (text === "") return;
					ensureInitialized(agent);
					if (!isRootAgent(agent)) return;
					const session = agent.session;
					if (reportLocks.has(session)) reportLocks.delete(session);
					const report = (notice) => transact(session, applyNotice, { text: notice });
					const messageId = String(message.id ?? "");

					// OFF, blocker decisions and review/cancel commands stay
					// available even when text mode switches are disabled: they are
					// the only way to resolve a wait or leave the gate.
					if (isOffCommand(text)) {
						disengage(agent);
						return;
					}
					const decision = isBlockedDecision(text);
					if (decision !== null) {
						const state = stateOf(session);
						const relevant = decision === "cancel"
							? (state.mode === "PLAN" && hasPlanDraft(state))
							: decision === "replan" || decision === "ignore"
								? state.mode === "REVIEW"
								: (state.mode === "PLAN" && state.blockers > 0);
						if (relevant) {
							const outcome = handleBlockedDecision(agent, decision, messageId);
							if (!outcome.ok) report(outcome.text);
							return;
						}
					}
					if (isApprovalOverride(text)) {
						const outcome = approvePlan(agent, { source: "override", messageId, override: true });
						if (!outcome.ok) report(outcome.text);
						return;
					}

					// Mode switches and approvals run first, so a combined sentence
					// such as `进入审查模式。独立审查` records the review request in
					// the mode it just entered.
					if (cfg.textModeSwitch === true) {
						if (isApprovalCommand(text)) {
							const outcome = approvePlan(agent, { source: "text", messageId, override: false });
							if (!outcome.ok) report(outcome.text);
							return;
						}
						const intent = detectModeIntent(text);
						if (intent !== null && intent.reason === "multiple") {
							report("检测到多个模式目标，未切换；请用 /mode 明确指定。");
							return;
						}
						if (intent !== null && intent.reason === "conditional") {
							report("检测到条件/时序表述，未切换；请单独发送「进入执行模式」或对应的切换命令。");
							return;
						}
						if (intent !== null && intent.target === "OFF") {
							disengage(agent);
							return;
						}
						if (intent !== null && intent.target === "EXECUTE") {
							report("进入 EXECUTE 需要显式批准命令：请单独发送「进入执行模式」。");
						} else if (intent !== null) {
							if (selectedMode(session) === intent.target) {
								report(`RIPER-5 已经是 ${intent.target}。`);
							} else if (reviewing.has(String(session.id))) {
								report("审查进行中，请稍候再切换。");
							} else {
								const problem = checkTarget(session, intent.target);
								if (problem !== null) {
									report(`未切换：${problem}`);
								} else {
									transact(session, appendAudit, { kind: "mode-text", target: intent.target, messageId });
									commitMode(agent, { mode: intent.target, planId: null, planApproved: false, contract: null });
									report(`模式已由用户文本切换到 ${intent.target}；请直接开始该模式的工作。`);
								}
							}
						}
					}

					// Review/cancel requests are evaluated against the (possibly
					// just-entered) mode. A failed switch still permits a legal
					// review request in the current mode.
					if (isCancelReviewRequest(text)) {
						const outcome = cancelReview(agent);
						if (!outcome.ok) report(outcome.text);
						return;
					}
					if (isIndependentReviewRequest(text)) {
						const outcome = requestReview(agent, "independent", messageId);
						if (!outcome.ok) report(outcome.text);
						return;
					}
					if (isSelfReviewRequest(text)) {
						const outcome = requestReview(agent, "self", messageId);
						if (!outcome.ok) report(outcome.text);
						return;
					}
				} catch (error) {
					inner.logger.warn("dsh-riper5: 处理用户文本触发的模式动作失败：%o", error);
				}
			});
			if (typeof disposeInbox === "function") disposers.push(disposeInbox);
		});
	}
};
