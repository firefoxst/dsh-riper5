/**
 * dsh-riper5 — RIPER-5 as a durable session state machine for DeepSeek Harness.
 *
 * The plugin contributes three gates around one folded state:
 *
 * 1. a sandbox gate: only EXECUTE runs with a write-capable sandbox,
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
	APPROVAL_ID,
	APPROVE_LABEL,
	CONCLUSION_DEVIATION,
	CONCLUSION_MATCH,
	KEEP_PLANNING_LABEL,
	MODES,
	childInheritedMode,
	createPlanId,
	effectiveCwdOf,
	guardDecision,
	isApprovalText,
	isDescendantSession,
	isSeededFork,
	isSubagentSession,
	nearMissModePhrase,
	ownedJobRows,
	parentSessionIdOf,
	resolveModePhrase,
	resolveModeToken,
	validatePlan,
	withinRoot
} from "./protocol.js";
import { REVIEW_SCHEMA, buildReviewPrompt, classifyReviewRisk, isLocalReviewProvider, normalizeReviewFindings, reviewerToolDenied } from "./review.js";
import { appendAudit, applyMode, applyNotice, applyPlan, applyPlanReview, applyReview, compactFindings, hasApprovedPlan, hasDraftPlan, initialState, normalizeState, shouldReviewPlan, stateRecordSchema } from "./state.js";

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
	/** Plain user sentences such as "同意" approve a plan that is under review. */
	autoApproveText: true,
	/** Whole sentences such as "进入规划模式" advance the mode from the text lane. */
	textModeSwitch: true,
	/** Exact tool names always denied. */
	denyTools: [],
	/** Tool-name prefixes always denied. */
	denyPrefixes: [],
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
	/** `risk` chooses a tier from the contract; `always` keeps full independent review. */
	reviewPolicy: "risk",
	/** Contract path patterns that always require full independent review. */
	reviewProtectedPaths: [
		"auth/",
		"security/",
		"permissions/",
		"migrations/",
		"secrets/",
		"credentials/",
		".github/",
		"ci/",
		"deploy/",
		"infra/",
		"package.json",
		"package-lock.json",
		"pnpm-lock.yaml",
		"yarn.lock",
		"cordis.patch.yml",
		"lib/index.js",
		"lib/protocol.js",
		"lib/review.js",
		"lib/state.js"
	],
	/** Contract path patterns that may use normal review when every file matches. */
	reviewLowRiskPaths: ["docs/", "doc/", "test/", "tests/", "locale/", "*.md", "*.txt"],
	/** Timeout for one scoped review; independent review uses reviewTimeoutMs. */
	reviewScopedTimeoutMs: 180_000,
	/** Extra tool names treated as shell commands (guard treats these as command tools). */
	shellTools: ["bash", "pwsh", "powershell", "shell"],
	/** MCP tool names/prefixes that are read-only and may run outside EXECUTE. */
	mcpReadOnlyTools: [],
	/** Kill descendants' jobs and close their terminals when leaving EXECUTE. */
	revokeRunningWork: true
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
		"- 计划含标题、`## 目标`、连续编号 `## 步骤`、`## 验证方式`；文件行 `- 文件：<路径>` 放步骤下或可选 `[更改规划]` 段。",
		"- 先独立审查，过审才弹审批；未批准不得写入。"
	].join("\n"),
	EXECUTE: [
		"### EXECUTE（执行）",
		"- 只改契约内文件。",
		"- 契约只管 write/edit/apply_patch；shell 与 run_code 不受契约约束，自行克制。",
		"- 按序实施并逐文件报结果；偏离即停写 blocker。",
		"- 完成后请用户 `/mode review`。"
	].join("\n"),
	REVIEW: [
		"### REVIEW（审查）",
		"- 只读。",
		"- 不自判、不自填 findings；调 `submit_review` 起新审查员。",
		"- 插件按 blocker 定结论；只收可选 `focus`。"
	].join("\n")
};

/**
 * Validate and freeze the deployment config. Unknown keys fail at load so a
 * typo cannot silently disable a gate.
 *
 * @param {unknown} raw - Raw plugin config.
 * @returns {typeof DEFAULT_CONFIG} Validated config.
 */
export function resolveConfig(raw) {
	const config = raw ?? {};
	if (typeof config !== "object" || Array.isArray(config)) throw new Error("dsh-riper5 配置必须是对象");
	const unknown = Object.keys(config).filter((key) => !Object.hasOwn(DEFAULT_CONFIG, key));
	if (unknown.length > 0) throw new Error(`dsh-riper5 配置包含未知键：${unknown.join(", ")}（可用：${Object.keys(DEFAULT_CONFIG).join(", ")}）`);
	const merged = { ...DEFAULT_CONFIG, ...config };
	for (const key of ["manageSandbox", "strictBash", "autoApproveText", "textModeSwitch", "revokeRunningWork"]) {
		if (typeof merged[key] !== "boolean") throw new Error(`dsh-riper5 配置 ${key} 必须是布尔值`);
	}
	if (merged.executeMode !== "workspace-write" && merged.executeMode !== "restore") {
		throw new Error('dsh-riper5 配置 executeMode 只能是 "workspace-write" 或 "restore"');
	}
	for (const key of ["denyTools", "denyPrefixes", "shellTools", "mcpReadOnlyTools", "reviewProtectedPaths", "reviewLowRiskPaths"]) {
		if (!Array.isArray(merged[key]) || merged[key].some((entry) => typeof entry !== "string")) {
			throw new Error(`dsh-riper5 配置 ${key} 必须是字符串数组`);
		}
		merged[key] = merged[key].filter((entry) => entry !== "");
	}
	if (merged.reviewPolicy !== "risk" && merged.reviewPolicy !== "always") {
		throw new Error('dsh-riper5 配置 reviewPolicy 只能是 "risk" 或 "always"');
	}
	if (!Number.isSafeInteger(merged.reviewScopedTimeoutMs) || merged.reviewScopedTimeoutMs <= 0 || merged.reviewScopedTimeoutMs > 2_147_483_647) throw new Error("dsh-riper5 配置 reviewScopedTimeoutMs 必须是 1..2147483647 的整数");
	if (typeof merged.reviewProvider !== "string" || merged.reviewProvider.trim() === "") throw new Error("dsh-riper5 配置 reviewProvider 必须是非空字符串");
	if (!Number.isSafeInteger(merged.reviewTimeoutMs) || merged.reviewTimeoutMs <= 0 || merged.reviewTimeoutMs > 2_147_483_647) throw new Error("dsh-riper5 配置 reviewTimeoutMs 必须是 1..2147483647 的整数");
	if (merged.reviewAgentPreset !== null && (typeof merged.reviewAgentPreset !== "string" || merged.reviewAgentPreset.trim() === "")) {
		throw new Error("dsh-riper5 配置 reviewAgentPreset 必须是 null 或非空字符串");
	}
	if (typeof merged.allowContextInheritingReviewer !== "boolean") throw new Error("dsh-riper5 配置 allowContextInheritingReviewer 必须是布尔值");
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
			throw new Error("dsh-riper5 配置 reviewAgentOptions.provider 必须与 reviewProvider 一致；独立审查只允许一个 provider，避免用 agentOptions 绕开独立检查");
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

/** The plugin entry point. */
export default {
	name,
	async apply(ctx, rawConfig) {
		const cfg = resolveConfig(rawConfig);
		/** Sessions whose initial/fork state has been reconciled once. */
		const initialized = new WeakSet();
		/** session id → plan-approval waiter (one at a time). */
		const approvalWaiters = new Map();
		/** Child session ids currently acting as independent reviewers. */
		const reviewerSessions = new Set();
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
			const expectedSandbox = (mode, sandboxBefore) => {
				if (mode === "EXECUTE") return cfg.executeMode === "restore" ? (sandboxBefore ?? "workspace-write") : "workspace-write";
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
			const reconcileSandbox = (session, mode, sandboxBefore) => {
				if (!cfg.manageSandbox || mode === null || mode === "OFF") return false;
				const expected = expectedSandbox(mode, sandboxBefore);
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
						reconcileSandbox(child.session, mode, childState.sandboxBefore);
					} else {
						transact(child.session, applyMode, {
							mode,
							planId: null,
							planApproved: false,
							contract: null,
							sandboxBefore: childState.sandboxBefore ?? snapshotSandbox(child.session)
						});
						reconcileSandbox(child.session, mode, childState.sandboxBefore ?? null);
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
				const previous = stateOf(session);
				const sandboxBefore = previous.sandboxBefore ?? snapshotSandbox(session);
				const mode = intent.mode;
				if (mode === "OFF") throw new Error("RIPER-5: OFF 必须通过 disengage 处理，不能走 commitMode");
				const planId = mode === "EXECUTE" ? (intent.planId ?? null) : null;
				const planApproved = mode === "EXECUTE" ? intent.planApproved === true : false;
				const contract = mode === "EXECUTE" ? (intent.contract ?? null) : null;
				transact(session, applyMode, {
					mode,
					planId,
					planApproved,
					contract,
					sandboxBefore: mode === "OFF" ? null : sandboxBefore
				});
				reconcileSandbox(session, mode, sandboxBefore);
				if (mode !== "EXECUTE") {
					const revoke = previous.mode === "EXECUTE" && cfg.revokeRunningWork;
					pinDescendants(agent, mode, revoke);
					// Leaving a write-capable EXECUTE stops both the root session's
					// own jobs/terminals and its children's; read-only mode changes
					// must not kill user shells.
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
					reconcileSandbox(session, mode, sandboxBefore);
					// Mark only after the commit succeeded: a failed init must be retried
					// on the next step instead of leaving the session in fail-open limbo.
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
						reconcileSandbox(session, mode, state.sandboxBefore);
					}
				}
				initialized.add(session);
				return stateOf(session);
			};

			/** Read-only precondition check for a requested mode target. */
			const checkTarget = (session, target) => {
				const state = stateOf(session);
				if (target === "EXECUTE") {
					if (!state.planApproved || typeof state.planId !== "string" || state.contract === null || typeof state.contract.base !== "string" || state.contract.base === "") {
						return "进入 EXECUTE 需要先通过 propose_plan 获得批准：请用 /mode plan 规划并提交计划。";
					}
				}
				if (target === "REVIEW" && state.mode !== "EXECUTE") {
					return "REVIEW 只能从 EXECUTE 进入：请先完成执行，再执行 /mode review。";
				}
				return null;
			};

			/**
			 * Request a target mode: commit now, or refuse while a turn is open.
			 */
			const requestMode = (agent, target) => {
				const session = agent.session;
				const state = stateOf(session);
				const selected = selectedMode(session);
				if (selected === target) return { ok: true, text: `RIPER-5 已经是 ${target}。` };
				const turnOpen = () => {
					try {
						return inner.agents.turnBoundaryOf(session).openTurnStartSeq !== null;
					} catch {
						return false;
					}
				};
				if (target === "EXECUTE") {
					if (turnOpen()) return { ok: false, text: "当前步骤仍在执行，请在本轮结束后再切换模式。" };
					const approved = approveDraft(agent, { source: "command", messageId: null });
					if (approved !== null) {
						transact(session, applyNotice, { text: `已按 /mode execute 批准计划 ${approved.planId} 并进入 EXECUTE，请按契约文件实施。` });
						return { ok: true, text: `RIPER-5 已批准草稿计划 ${approved.planId} 并进入 EXECUTE。契约：${approved.contract.files.join("、")}` };
					}
				}
				const problem = checkTarget(session, target);
				if (problem !== null) return { ok: false, text: problem };
				const intent = {
					mode: target,
					planId: target === "EXECUTE" ? state.planId : null,
					planApproved: target === "EXECUTE" ? state.planApproved : false,
					contract: target === "EXECUTE" ? state.contract : null,
				};
				if (turnOpen()) return { ok: false, text: "当前步骤仍在执行，请在本轮结束后再切换模式。" };
				commitMode(agent, intent);
				const suffix = target === "EXECUTE" && intent.contract !== null ? ` 契约：${intent.contract.files.join("、")}` : "";
				return { ok: true, text: `RIPER-5 已切换到 ${target}。${suffix}` };
			};

			/** Leave RIPER-5: restore the sandbox and stop live work in the whole tree. */
			const disengage = (agent) => {
				const session = agent.session;
				const state = stateOf(session);
				if (state.mode === "OFF") return { ok: true, text: "RIPER-5 已经是关闭状态。" };
				let killed = 0;
				for (const target of [agent, ...descendantsOf(agent)]) {
					const targetSession = target.session;
					const targetState = stateOf(targetSession);
					if (targetState.mode === "OFF") continue;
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

			/**
			 * Switch into a read-only mode from a user sentence. This runs while the
			 * message is admitted, before the turn's first step, so it commits directly
			 * instead of using requestMode's open-turn guard: the sentence is the user's
			 * own instruction and the turn starts after this listener returns. EXECUTE
			 * and OFF have their own lanes (plan approval, sandbox restore).
			 *
			 * @param {object} agent - Live root agent.
			 * @param {"RESEARCH"|"INNOVATE"|"PLAN"|"REVIEW"} target - Target mode.
			 * @param {object} message - Inbox message that carried the sentence.
			 * @returns {void}
			 */
			const switchFromText = (agent, target, message) => {
				const session = agent.session;
				const problem = checkTarget(session, target);
				if (problem !== null) {
					transact(session, applyNotice, { text: `文本触发未切换到 ${target}：${problem}` });
					return;
				}
				transact(session, appendAudit, { kind: "mode-text", target, messageId: String(message.id ?? "") });
				commitMode(agent, { mode: target, planId: null, planApproved: false, contract: null });
				transact(session, applyNotice, { text: `模式已由用户文本切换到 ${target}，请在本次回复里直接开始该模式的工作。` });
			};

			/**
			 * Approve the stored plan draft and start EXECUTE. A draft only exists
			 * after the user cancelled the approval card or chose "keep planning";
			 * both `/mode execute` and the text lane use this one entry so the audit
			 * records the real source.
			 *
			 * @param {object} agent - Live root agent.
			 * @param {{source: string, messageId: string | null}} origin - Who approved.
			 * @returns {{planId: string, contract: object} | null} The approved draft, or null when there is none.
			 */
			const approveDraft = (agent, { source, messageId }) => {
				const session = agent.session;
				const state = stateOf(session);
				if (!hasDraftPlan(state)) return null;
				const planId = state.planId;
				const contract = state.contract;
				transact(session, appendAudit, { kind: "approval", planId, source, messageId, approvedAt: Date.now() });
				commitMode(agent, { mode: "EXECUTE", planId, planApproved: true, contract });
				return { planId, contract };
			};

			/** Human-readable state summary. */
			const statusReport = (agent) => {
				const session = agent.session;
				const state = stateOf(session);
				const mode = state.mode ?? "未初始化";
				const lines = [`RIPER-5 模式：${mode}`];
				if (state.planId !== null) {
					lines.push(`planId：${state.planId}（${state.planApproved ? "已批准" : "未批准"}）`);
				}
				if (state.contract !== null) lines.push(`契约文件：${state.contract.files.join("、")}`);
				if (state.blockers > 0) lines.push(`最近审查 blocker：${state.blockers}`);
				if (state.reviewer !== null) lines.push(`最近审查员：${state.reviewer.agentId}（${state.reviewer.provider}，${state.lastReviewScope ?? "unknown"}）`);
				lines.push(`状态存储：${storageStatus(session)}${state.updatedAt === null ? "" : `（updatedAt ${new Date(state.updatedAt).toISOString()}）`}`);
				if (state.lastReviewScope !== null) lines.push(`最近审查档位：${state.lastReviewScope}`);
				if (state.notice !== null) lines.push(`提示：${state.notice}`);
				try {
					lines.push(`沙箱：${resolveSandbox(session).mode}（engage 前：${state.sandboxBefore ?? "未知"}）`);
				} catch {
					lines.push("沙箱：未知");
				}
				lines.push("可用切换：" + MODES.map((entry) => entry.toLowerCase()).join(" | ") + "（也支持 研究/创新/规划/执行/评审/关闭）");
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
						reconcileSandbox(agent.session, state.mode, state.sandboxBefore);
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
						const planId = state.planId;
						const contract = state.contract;
						const approved = state.planApproved;
						const lines = [
							`## RIPER-5 会话协议（当前模式：${mode}）`,
							"这是一道部署强制的闸门，优先级高于用户的临时要求；被拒绝的工具调用就是最终结果，不要绕过或重试越权操作。",
							"每轮回复的第一行写 `[MODE: " + mode + "]`。",
							MODE_SECTIONS[mode] ?? ""
						];
						if (mode === "EXECUTE") {
							if (approved === true && contract !== null && hasApprovedPlan(state)) {
								lines.push(`已批准计划：\`${planId}\`（已批准）`);
								lines.push(`契约文件（只允许改这些）：${contract.files.map((file) => `\`${file}\``).join("、")}`);
							} else {
								lines.push("警告：当前没有有效的已批准计划，写入会被拒绝；请先在 PLAN 模式提交计划。");
							}
						}
						if (mode === "PLAN" && planId !== null && contract !== null) {
							lines.push(`已提交计划：\`${planId}\`（等待审批；重新提交会生成新的 planId）。契约文件：${contract.files.map((file) => `\`${file}\``).join("、")}`);
						}
						if (state.blockers > 0) {
							lines.push(`上一轮审查记录了 ${state.blockers} 个 blocker，planId 已作废；请回到 PLAN 修复后重新提交计划。`);
							for (const finding of state.lastFindings.filter((entry) => entry.severity === "blocker").slice(0, 5)) {
								lines.push(`- ${finding.file ?? "未指定文件"}${finding.line === null ? "" : `:${finding.line}`} — ${finding.evidence}`);
							}
						}
						if (state.notice !== null) lines.push(`提示：${state.notice}`);
						const storage = storageStatus(session);
						if (storage !== "持久化") lines.push(`状态存储：${storage}`);
						if (cfg.manageSandbox && mode !== "EXECUTE") lines.push(`沙箱：read-only（engage 前的模式：${state.sandboxBefore ?? "未知"}，可用 /mode off 还原）。`);
						return lines.filter((line) => line !== "").join("\n");
					} catch (error) {
						inner.logger.warn("dsh-riper5: 生成模式提示失败：%o", error);
						return "";
					}
				}
			}));

			// -------------------------------------------------------------- tools
			/** Ask the user (or the text lane) to approve the plan. */
			const askApproval = async (agent, exec, planText) => {
				const interaction = inner.get("userQuestions");
				if (interaction === undefined) {
					throw new Error("当前会话没有可用的用户提问通道；计划已保存为草稿，请用户执行 /mode execute 批准后进入执行模式。");
				}
				const waiter = { ac: new AbortController(), approvedBy: null };
				const onAbort = () => waiter.ac.abort();
				if (exec.signal !== undefined) exec.signal.addEventListener("abort", onAbort, { once: true });
				approvalWaiters.set(agent.session.id, waiter);
				let answer;
				try {
					answer = await interaction.ask({
						questions: [{
							id: APPROVAL_ID,
							header: "RIPER-5 计划审批",
							question: "批准这份计划并进入 EXECUTE 吗？批准后立即生效，且只能修改契约文件。",
							detail: planText,
							options: [{
								label: APPROVE_LABEL,
								description: "进入 EXECUTE：沙箱切到 workspace-write，写入限制在契约文件内。"
							}, {
								label: KEEP_PLANNING_LABEL,
								description: "留在 PLAN：反馈会回到模型，用于修订计划。"
							}]
						}],
						agent,
						signal: waiter.ac.signal
					});
				} catch (cause) {
					if (waiter.approvedBy !== null) return { approved: true, approvedBy: waiter.approvedBy };
					if (cause?.code === "ASK_CANCELLED" || cause?.name === "AbortError" || exec.signal?.aborted === true) {
						// Cancellation is a normal outcome: end the turn instead of throwing,
						// otherwise the model re-asks and the cancellation loops.
						return { approved: false, cancelled: true };
					}
					throw cause;
				} finally {
					approvalWaiters.delete(agent.session.id);
					if (exec.signal !== undefined) exec.signal.removeEventListener("abort", onAbort);
				}
				const items = Array.isArray(answer?.answers) ? answer.answers.filter((item) => item?.id === APPROVAL_ID) : [];
				const item = items.length === 1 ? items[0] : undefined;
				if (item?.selected?.length === 1 && item.selected[0] === APPROVE_LABEL && item.custom === undefined) {
					return { approved: true, approvedBy: null };
				}
				const feedback = typeof item?.custom === "string" ? item.custom.trim() : "";
				return { approved: false, feedback, cancelled: false };
			};

			const proposePlan = {
				name: "propose_plan",
				description: "Use only in PLAN mode. Submit the markdown plan: `# 标题`, `## 目标`, `## 步骤` from 1, `## 验证方式`, and `- 文件：<path>` lines under steps or in an optional `[更改规划]` block. Review is tiered by contract risk: independent for protected/unknown paths, scoped for ordinary code, and human-only for low-risk docs/tests. Any blocker rejects it. Human approval starts EXECUTE with only those files writable. \"keep planning\" returns feedback in the result.",
				parameters: {
					type: "object",
					additionalProperties: false,
					properties: {
						plan: {
							type: "string",
							description: "Complete plan as markdown: `# 标题`, `## 目标`, `## 步骤` numbered consecutively, `## 验证方式`, and `- 文件：<path>` lines for each file to modify."
						}
					},
					required: ["plan"]
				},
				output: {
					schema: {
						type: "object",
						additionalProperties: false,
						properties: {
							approved: { type: "boolean" },
							planId: { type: "string" },
							files: { type: "array", items: { type: "string" } },
							review: {
								type: "object",
								additionalProperties: false,
								properties: {
									blockers: { type: "integer" },
									findings: { type: "array", items: { type: "object", additionalProperties: true } }
								},
								required: ["blockers", "findings"]
							},
							message: { type: "string" },
							feedback: { type: "string" }
						},
						required: ["approved", "planId", "files", "review", "message", "feedback"]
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
					const { files, hash, text } = validatePlan(args?.plan);
					const base = sessionCwd(session);
					const risk = classifyReviewRisk({
						files,
						base,
						workspaceRoot: inner.sandboxPolicy.workspaceRoot,
						policy: cfg.reviewPolicy,
						protectedPaths: cfg.reviewProtectedPaths,
						lowRiskPaths: cfg.reviewLowRiskPaths
					});
					const scope = risk.scope;
					const shouldReview = shouldReviewPlan(state, hash, scope, base);
					let review = { findings: [], reviewer: null, skipped: !shouldReview, scope, risk: risk.reasons, error: null };
					if (shouldReview && scope !== "normal") {
						try {
							review = { ...(await runIndependentReview(agent, exec, { kind: "plan", planText: text, hash, files, scope })), skipped: false, scope, risk: risk.reasons, error: null };
						} catch (error) {
							const reason = error instanceof Error ? error.message : String(error);
							transact(session, appendAudit, { kind: "plan-review", hash, scope, risk: risk.reasons, error: reason, accepted: false });
							// Fail closed: a failed required review must not leave an older
							// draft that /mode execute could approve.
							transact(session, applyPlanReview, { hash, findings: [], blockers: 0, reviewer: null, accepted: false, scope, base, risk: risk.reasons });
							throw new Error(`计划审查失败（${scope}）：${reason}`);
						}
					} else if (!shouldReview) {
						transact(session, appendAudit, { kind: "plan-review", hash, scope, risk: risk.reasons, skipped: true });
					} else {
						transact(session, appendAudit, { kind: "plan-review", hash, scope, risk: risk.reasons, normal: true });
					}
					const planBlockers = review.findings.filter((finding) => finding.severity === "blocker");
					if (review.error === null) {
						transact(session, applyPlanReview, {
							hash,
							findings: review.findings,
							blockers: planBlockers.length,
							reviewer: review.reviewer,
							accepted: planBlockers.length === 0,
							scope,
							base,
							risk: risk.reasons
						});
					}
					if (planBlockers.length > 0) {
						const list = planBlockers.map((blocker, index) => `${index + 1}. ${blocker.file === null ? "未指定文件" : blocker.file}${blocker.line === null ? "" : `:${blocker.line}`} — ${blocker.evidence}`).join("\n");
						throw new Error(`独立审查未通过：${planBlockers.length} 个 blocker，计划未进入人工审批。待修清单：\n${list}`);
					}
					const planId = createPlanId(hash);
					transact(session, applyPlan, { planId, hash, files, text, base });
					const approvalNotes = [`审查档位：${scope}（${risk.reasons.join("；")}）`];
					const approvalWarnings = [];
					if (review.skipped) approvalWarnings.push(`⚠ 本次正文与已审正文相同，沿用上次 ${scope} 审查记录。`);
					if (scope === "normal") approvalWarnings.push("⚠ 低风险计划：未启动独立审查，请人工确认契约文件与验证方式。");
					if (scope === "scoped") approvalWarnings.push("ℹ 轻量独立审查（scoped）：只核对契约文件、计划与验证。");
					const outsideRoot = files.filter((file) => !withinRoot(file, inner.sandboxPolicy.workspaceRoot, base));
					if (outsideRoot.length > 0) approvalWarnings.push(`⚠ ${outsideRoot.length} 个契约文件在工作区外，EXECUTE 沙箱为 workspace-write，写入可能需要宿主提权审批：${outsideRoot.slice(0, 5).join("、")}`);
					const approvalDetail = [...approvalNotes, ...approvalWarnings, text].join("\n\n");
					const outcome = await askApproval(agent, exec, approvalDetail);
					if (outcome.cancelled === true) {
						// The user dismissed the approval card; end the turn explicitly so
						// the model does not immediately re-open the same question.
						if (typeof exec.concludeTurn === "function") exec.concludeTurn();
						transact(session, appendAudit, { kind: "approval", planId, source: "cancelled", messageId: null });
						return {
							approved: false,
							planId,
							files,
							review: { blockers: 0, findings: review.findings },
							message: `计划审批已取消：计划草稿已保留，仍在 PLAN；再次提交会生成新 planId，同一正文沿用上次 ${scope} 审查记录，正文变化会重新审查。`,
							feedback: ""
						};
					}
					if (!outcome.approved) {
						return {
							approved: false,
							planId,
							files,
							review: { blockers: 0, findings: review.findings },
							message: outcome.feedback === ""
								? "用户选择继续完善计划；请修订计划后再次调用 propose_plan。"
								: `用户选择继续完善计划，反馈：${outcome.feedback}`,
							feedback: outcome.feedback
						};
					}
					const approvedAt = Date.now();
					transact(session, appendAudit, {
						kind: "approval",
						planId,
						source: outcome.approvedBy === null ? "card" : "text",
						messageId: outcome.approvedBy === null ? null : outcome.approvedBy.messageId,
						approvedAt
					});
					commitMode(agent, {
						mode: "EXECUTE",
						planId,
						planApproved: true,
						contract: { files, hash, base }
					});
					if (outcome.approvedBy !== null) {
						// The approval sentence is also a normal user message; the notice
						// survives this mode change because it is written after commitMode.
						transact(session, applyNotice, { text: `用户文本「${outcome.approvedBy.text}」已作为计划批准；该消息本身仍会作为普通消息进入对话，请不要把它当成新的任务。` });
					}
					const channel = outcome.approvedBy === null ? "审批卡片" : `用户文本「${outcome.approvedBy.text}」`;
					const reviewSummary = review.skipped
						? `本次正文与已审正文相同，沿用上次 ${scope} 审查记录`
						: scope === "normal"
							? "低风险计划：未独立审查"
							: `${scope === "scoped" ? "轻量独立审查" : "独立审查"}员 ${review.reviewer.agentId} 无 blocker`;
					const outsideNote = outsideRoot.length > 0 ? ` 注意：${outsideRoot.length} 个契约文件在工作区外，写入可能需要宿主提权审批。` : "";
					return {
						approved: true,
						planId,
						files,
						review: { blockers: 0, findings: review.findings },
						message: `计划已获批准（${channel}）。${reviewSummary}；EXECUTE 已立即生效，仅可修改契约文件：${files.join("、")}。${outsideNote}`,
						feedback: ""
					};
				}
			};

			/** Render one caught error for a tool result without leaking a stack. */
			const reviewError = (error) => error instanceof Error ? error.message : String(error);

			/**
			 * Spawn a fresh reviewer, wait for its structured verdict, and dispose it.
			 * The reviewer is always a fresh child; `scope` only narrows its prompt
			 * and timeout. Every failure path throws: the caller must not fall back
			 * to self-review.
			 *
			 * @param {object} agent - The parent agent that owns the gate.
			 * @param {object} exec - Tool execution context (signal/cwd).
			 * @param {object} options - Review target.
			 * @param {"independent"|"scoped"} [options.scope] - Review tier.
			 * @returns {Promise<{findings: object[], reviewer: {agentId: string, provider: string, model: string | null}}>} Verdict.
			 */
			const runIndependentReview = async (agent, exec, options) => {
				const subagents = inner.get("subagents");
				if (subagents === undefined) throw new Error("当前部署没有 subagents 服务，无法启动独立审查员；本次操作失败关闭。");
				const provider = subagents.getProvider(cfg.reviewProvider);
				if (provider === undefined) throw new Error(`独立审查 provider "${cfg.reviewProvider}" 未注册；本次操作失败关闭。`);
				if (!isLocalReviewProvider(provider)) {
					throw new Error(`独立审查 provider "${cfg.reviewProvider}" 不是本地 provider；外部 provider 的只读工具约束无法由本插件保证，本次操作失败关闭。`);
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
				const scope = options.scope === "scoped" ? "scoped" : "independent";
				const timeoutMs = scope === "scoped" ? cfg.reviewScopedTimeoutMs : cfg.reviewTimeoutMs;
				const prompt = buildReviewPrompt({ ...options, scope, cwd });
				const timeout = AbortSignal.timeout(timeoutMs);
				const signal = exec.signal === undefined ? timeout : AbortSignal.any([exec.signal, timeout]);
				let activation;
				try {
					// SubagentActivationSpec is flat; do not wrap these fields in `request`.
					activation = await subagents.startActivation({
						provider: cfg.reviewProvider,
						label: `dsh-riper5 ${scope} ${options.kind} review`,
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
					throw new Error(`独立审查员启动失败：${reviewError(error)}`);
				}
				const reviewerId = String(activation.childId);
				reviewerSessions.add(reviewerId);
				try {
					const childAgent = inner.get("agents")?.get?.(reviewerId);
					if (childAgent !== undefined) {
						const childState = stateOf(childAgent.session);
						const sandboxBefore = childState.sandboxBefore ?? snapshotSandbox(childAgent.session);
						transact(childAgent.session, applyMode, { mode: "RESEARCH", planId: null, planApproved: false, contract: null, sandboxBefore });
						reconcileSandbox(childAgent.session, "RESEARCH", sandboxBefore);
					}
				} catch (error) {
					inner.logger.warn("dsh-riper5: 设置审查员会话模式失败：%o", error);
				}
				try {
					const result = await activation.result;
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
					if (timeout.aborted) throw new Error(`独立审查超时（${timeoutMs}ms，${scope}）。`);
					throw new Error(`独立审查失败：${reviewError(error)}`);
				} finally {
					try {
						await activation.dispose();
					} catch (error) {
						inner.logger.warn("dsh-riper5: 释放独立审查员失败：%o", error);
					} finally {
						reviewerSessions.delete(reviewerId);
					}
				}
			};

			const submitReview = {
				name: "submit_review",
				description: "Use only in REVIEW mode. Verify the implementation against the approved plan with the contract's review tier: a fresh independent or scoped reviewer for protected/ordinary code, or a normal-review record for low-risk docs/tests. You cannot pass findings; any blocker returns to PLAN.",
				parameters: {
					type: "object",
					additionalProperties: false,
					properties: {
						focus: {
							type: "string",
							description: "Optional extra focus for the reviewer (e.g. a risky file). It cannot replace the reviewer's own evidence."
						}
					}
				},
				output: {
					schema: {
						type: "object",
						additionalProperties: false,
						properties: {
							accepted: { type: "boolean" },
							blockers: { type: "integer" },
							nextMode: { type: "string" },
							findings: { type: "array", items: { type: "object", additionalProperties: true } },
							reviewer: { type: "object", additionalProperties: true },
							message: { type: "string" }
						},
						required: ["accepted", "blockers", "nextMode", "findings", "reviewer", "message"]
					},
					render: (_args, value) => [{ type: "text", text: String(value?.message ?? "") }]
				},
				execute: async (args, exec) => {
					const agent = exec.agent;
					if (agent === undefined) throw new Error("submit_review 需要一个活动会话");
					ensureInitialized(agent);
					const session = agent.session;
					const state = stateOf(session);
					if (state.mode !== "REVIEW") {
						throw new Error(`submit_review 只能在 REVIEW 模式调用；当前模式：${state.mode ?? "未初始化"}。EXECUTE 完成后请让用户执行 /mode review。`);
					}
					const reviewOf = state.reviewOf;
					if (reviewOf === null) throw new Error("没有可审查的已执行计划：请先完成 PLAN → EXECUTE → /mode review。");
					if (typeof state.planText !== "string" || state.planText.trim() === "") {
						throw new Error("计划正文未记录（可能是旧版本事件）：无法让独立审查员对照计划；请重新 propose_plan 并执行后再审查。");
					}
					const focus = typeof args?.focus === "string" ? args.focus.trim() : "";
					const reviewBase = typeof reviewOf.base === "string" && reviewOf.base !== "" ? reviewOf.base : null;
					const risk = classifyReviewRisk({
						files: reviewOf.files ?? [],
						base: reviewBase,
						workspaceRoot: inner.sandboxPolicy.workspaceRoot,
						policy: cfg.reviewPolicy,
						protectedPaths: cfg.reviewProtectedPaths,
						lowRiskPaths: cfg.reviewLowRiskPaths
					});
					const scope = risk.scope;
					if (scope === "normal") {
						const reviewer = { agentId: "normal-review", provider: "none", model: null };
						transact(session, applyReview, {
							conclusion: CONCLUSION_MATCH,
							blockers: 0,
							findings: [],
							planId: reviewOf.planId,
							hash: reviewOf.hash,
							files: reviewOf.files ?? [],
							base: reviewBase,
							reviewer,
							scope,
							risk: risk.reasons
						});
						return {
							accepted: true,
							blockers: 0,
							nextMode: "REVIEW",
							findings: [],
							reviewer,
							message: `低风险实施（${risk.reasons.join("；")}）：未启动独立审查，请人工确认契约文件与验证结果。会话保持 REVIEW 只读。`
						};
					}
					const review = await runIndependentReview(agent, exec, {
						kind: "implementation",
						planText: state.planText,
						planId: reviewOf.planId,
						hash: reviewOf.hash ?? undefined,
						files: reviewOf.files ?? [],
						focus,
						scope
					});
					const findings = review.findings;
					const blockers = findings.filter((finding) => finding.severity === "blocker");
					const effectiveConclusion = blockers.length > 0 ? CONCLUSION_DEVIATION : CONCLUSION_MATCH;
					transact(session, applyReview, {
						conclusion: effectiveConclusion,
						blockers: blockers.length,
						findings,
						planId: reviewOf.planId,
						hash: reviewOf.hash,
						files: reviewOf.files ?? [],
						base: reviewBase,
						reviewer: review.reviewer,
						scope,
						risk: risk.reasons
					});
					if (blockers.length > 0) {
						commitMode(agent, { mode: "PLAN", planId: null, planApproved: false, contract: null });
						const list = blockers.map((blocker, index) => `${index + 1}. ${blocker.file === null ? "未指定文件" : blocker.file}${blocker.line === null ? "" : `:${blocker.line}`} — ${blocker.evidence}`).join("\n");
						return {
							accepted: false,
							blockers: blockers.length,
							nextMode: "PLAN",
							findings,
							reviewer: review.reviewer,
							message: `${scope === "scoped" ? "轻量独立审查" : "独立审查"}员 ${review.reviewer.agentId} 记录了 ${blockers.length} 个 blocker；下一步回到 PLAN，planId 已作废。待修清单：\n${list}\n请修订计划并重新调用 propose_plan 获得批准。`
						};
					}
					return {
						accepted: true,
						blockers: 0,
						nextMode: "REVIEW",
						findings,
						reviewer: review.reviewer,
						message: `${scope === "scoped" ? "轻量独立审查" : "独立审查"}员 ${review.reviewer.agentId} 通过（0 个 blocker）：${effectiveConclusion}。会话保持 REVIEW 只读；如需继续改动，请让用户 /mode plan 重新规划。`
					};
				}
			};

			disposers.push(inner.tools.register(proposePlan, { when: ({ agent }) => agent !== undefined && isRootAgent(agent) && selectedMode(agent.session) === "PLAN" }));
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
									text: `RIPER-5 未知模式 "${token}"；可用：${MODES.map((mode) => mode.toLowerCase()).join(", ")}（也支持 研究/创新/规划/执行/评审/关闭）`
								};
							}
							const outcome = target === "OFF" ? disengage(agent) : requestMode(agent, target);
							return outcome.ok ? { kind: "success", text: outcome.text } : { kind: "error", text: `RIPER-5 未切换：${outcome.text}` };
						} catch (error) {
							return { kind: "error", text: `RIPER-5 命令失败：${error instanceof Error ? error.message : String(error)}` };
						}
					}
				}));
			});

			// --------------------------------- text lane (approval + mode advance)
			const disposeInbox = inner.on("agent/inbox/inserted", ({ agent, message }) => {
				try {
					if (message?.source?.kind !== "user") return;
					const text = messageText(message);
					if (text === "") return;
					const waiter = approvalWaiters.get(agent.session.id);
					if (waiter !== undefined && cfg.autoApproveText && isApprovalText(text)) {
						waiter.approvedBy = { text, messageId: String(message.id ?? "") };
						waiter.ac.abort();
						return;
					}
					// An open approval card keeps the text lane: a mode phrase must not
					// answer the card or switch behind it.
					if (waiter !== undefined) return;
					if (cfg.textModeSwitch !== true) return;
					if (!isRootAgent(agent)) return;
					const target = resolveModePhrase(text);
					if (target === null) {
						// A natural sentence such as "进入规划模式。修一下插件" is close but
						// not an exact whole-sentence match; tell the user how to switch
						// instead of silently doing nothing.
						const nearMiss = nearMissModePhrase(text);
						if (nearMiss !== null) {
							const command = nearMiss.target === "OFF" ? "/mode off" : `/mode ${nearMiss.target.toLowerCase()}`;
							transact(agent.session, applyNotice, { text: `文本触发只认整句「${nearMiss.phrase}」，本条消息没有切换模式；请单独发送该句，或执行 ${command}。` });
						}
						return;
					}
					if (stateOf(agent.session).mode === target) return;
					if (target === "EXECUTE") {
						const approved = approveDraft(agent, { source: "text", messageId: String(message.id ?? "") });
						if (approved === null) {
							transact(agent.session, applyNotice, { text: "文本触发未切换到 EXECUTE：当前没有已提交的计划草稿，请先在 PLAN 模式提交计划并完成审批。" });
						} else {
							transact(agent.session, applyNotice, { text: `已按用户文本批准计划 ${approved.planId} 并进入 EXECUTE，请按契约文件实施。` });
						}
					}
					else if (target === "OFF") disengage(agent);
					else switchFromText(agent, target, message);
				} catch (error) {
					inner.logger.warn("dsh-riper5: 处理用户文本触发的模式动作失败：%o", error);
				}
			});
			if (typeof disposeInbox === "function") disposers.push(disposeInbox);
		});
	}
};
