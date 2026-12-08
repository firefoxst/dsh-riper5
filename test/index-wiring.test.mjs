import assert from "node:assert/strict";
import test from "node:test";
import plugin from "../lib/index.js";

/** Minimal Host mock: one root agent, no storage, optional services. */
function harness(services = {}, childAgent = null) {
	const captured = {
		guard: null,
		tools: new Map(),
		handlers: new Map(),
		command: null,
		section: null,
		events: []
	};
	const session = {
		id: "session-root",
		header: { cwd: "D:\\Workspace\\Demo", isSeeded: false },
		append(event, payload) {
			captured.events.push({ event, payload });
		}
	};
	const agent = { session };
	const agents = {
		list() {
			return childAgent === null ? [agent] : [agent, childAgent];
		},
		get(id) {
			return childAgent !== null && String(id) === String(childAgent.session.id) ? childAgent : undefined;
		},
		turnBoundaryOf() {
			return { openTurnStartSeq: null };
		}
	};
	const inner = {
		logger: { warn() {} },
		get(name) {
			return name === "agents" ? agents : services[name];
		},
		on(name, handler) {
			captured.handlers.set(name, handler);
			return () => {};
		},
		inject(_deps, callback) {
			callback({ commands: { register: (definition) => { captured.command = definition; return () => {}; } } });
		},
		tools: {
			guard(guard) {
				captured.guard = guard;
				return () => {};
			},
			register(definition, options) {
				captured.tools.set(definition.name, { definition, options });
				return () => {};
			}
		},
		systemPrompt: {
			getSectionOrder() {
				return 500;
			},
			section(section) {
				captured.section = section;
				return () => {};
			}
		},
		sandboxPolicy: {
			workspaceRoot: "D:\\Workspace\\Demo",
			defaultMode: "workspace-write",
			overrideOf() {
				return undefined;
			},
			resolve() {
				return { mode: "read-only" };
			}
		},
		agents
	};
	const ctx = {
		effect() {
			return () => {};
		},
		async inject(_deps, callback) {
			await callback(inner);
		}
	};
	return { ctx, agent, captured };
}

async function applied(config = {}, services = {}, childAgent = null) {
	const mock = harness(services, childAgent);
	await plugin.apply(mock.ctx, config);
	const preStep = mock.captured.handlers.get("agent/pre-step");
	assert.equal(typeof preStep, "function");
	const decision = await preStep({ agent: mock.agent, signal: new AbortController().signal }, async () => ({ kind: "pass" }));
	assert.equal(decision.kind, "pass");
	return mock;
}

function sendTo(mock, agent, text, id = "m1") {
	const handler = mock.captured.handlers.get("agent/inbox/inserted");
	assert.equal(typeof handler, "function");
	handler({ agent, message: { id, source: { kind: "user" }, content: [{ type: "text", text }] } });
}

function send(mock, text, id = "m1") {
	sendTo(mock, mock.agent, text, id);
}

function statusOf(mock, agent) {
	assert.equal(typeof mock.captured.command, "object");
	return mock.captured.command.handler({ agent, rawInput: "" }).text;
}

function status(mock) {
	return statusOf(mock, mock.agent);
}

function tool(mock, name) {
	const entry = mock.captured.tools.get(name);
	assert.ok(entry, `${name} must be registered`);
	return entry;
}

/** Fake subagents service that returns one fixed structured verdict. */
function fakeSubagents(findings = []) {
	return {
		getProvider() {
			return {
				prepareContinuable() {},
				inheritsParentContext: false,
				capabilities: { outputSchema: true }
			};
		},
		async startActivation() {
			return {
				childId: "reviewer-1",
				result: Promise.resolve({ stopReason: "completed", structured: { findings } }),
				dispose: async () => {}
			};
		}
	};
}

const PLAN_TEXT = ["# Fix", "## 目标", "fix it", "## 步骤", "1. change a.ts", "## 验证方式", "node --test"].join("\n");

async function toExecute(mock) {
	send(mock, "进入规划模式", "m-plan");
	const propose = tool(mock, "propose_plan");
	await propose.definition.execute({ plan: PLAN_TEXT }, { agent: mock.agent });
	send(mock, "进入执行模式", "m-exec");
	assert.match(status(mock), /模式：EXECUTE/u);
}

/** A subagents service whose activation result stays pending until resolved. */
function deferredSubagents() {
	let resolveResult;
	const activation = {
		childId: "reviewer-1",
		disposed: 0,
		result: new Promise((resolve) => { resolveResult = resolve; }),
		dispose() {
			this.disposed += 1;
			return Promise.resolve();
		}
	};
	return {
		activation,
		resolve(value) {
			resolveResult(value);
		},
		service: {
			getProvider() {
				return {
					prepareContinuable() {},
					inheritsParentContext: false,
					capabilities: { outputSchema: true }
				};
			},
			async startActivation() {
				return activation;
			}
		}
	};
}

function reviewerChild() {
	return {
		session: {
			id: "reviewer-1",
			header: { cwd: "D:\\Workspace\\Demo", isSeeded: false, origin: "subagent", parentSession: "session-root" },
			append() {}
		}
	};
}

test("apply wires the guard that denies writes in RESEARCH", async () => {
	const mock = await applied();
	assert.equal(typeof mock.captured.guard, "function");
	const guard = mock.captured.guard;
	assert.equal(typeof guard({ agent: mock.agent, name: "write", arguments: { file_path: "a.ts" } }), "string");
	assert.equal(guard({ agent: mock.agent, name: "read", arguments: { file_path: "a.ts" } }), undefined);
	assert.match(status(mock), /模式：RESEARCH/u);
});

test("a whole-sentence switch advances to PLAN and injects a read-only sandbox event", async () => {
	const mock = await applied();
	send(mock, "进入规划模式");
	assert.match(status(mock), /模式：PLAN/u);
	assert.ok(mock.captured.events.some((entry) => entry.event === "sandbox/mode" && entry.payload.mode === "read-only"));
	const propose = tool(mock, "propose_plan");
	assert.equal(propose.options.when({ agent: mock.agent }), true);
});

test("a conditional sentence does not switch", async () => {
	const mock = await applied();
	send(mock, "进入规划模式");
	send(mock, "等测试通过后再进入执行模式", "m2");
	assert.match(status(mock), /模式：PLAN/u);
	assert.match(status(mock), /条件\/时序/u);
});

test("approval without a draft is refused", async () => {
	const mock = await applied();
	send(mock, "进入规划模式");
	send(mock, "进入执行模式", "m2");
	assert.match(status(mock), /模式：PLAN/u);
	assert.match(status(mock), /没有可批准的计划草稿/u);
});

test("propose_plan stores a no-file draft and the approval command enters EXECUTE", async () => {
	const mock = await applied();
	send(mock, "进入规划模式");
	const propose = tool(mock, "propose_plan");
	const plan = ["# Brief", "## 目标", "write a brief", "## 步骤", "1. outline", "2. review", "## 验证方式", "read it back"].join("\n");
	const result = await propose.definition.execute({ plan }, { agent: mock.agent });
	assert.equal(result.status, "draft");
	assert.deepEqual(result.files, []);
	assert.match(result.message, /展示/u);
	send(mock, "进入规划模式", "m2");
	assert.match(status(mock), /planId：/u);
	send(mock, "进入执行模式", "m3");
	assert.match(status(mock), /模式：EXECUTE/u);
	assert.ok(mock.captured.events.some((entry) => entry.event === "sandbox/mode" && entry.payload.mode === "read-only"));
});

test("review entry and a self-review blocker lock tools, and 回到规划 returns to PLAN", async () => {
	const mock = await applied();
	send(mock, "进入规划模式");
	const propose = tool(mock, "propose_plan");
	const plan = ["# Fix", "## 目标", "fix it", "## 步骤", "1. change a.ts", "## 验证方式", "node --test"].join("\n");
	await propose.definition.execute({ plan }, { agent: mock.agent });
	send(mock, "进入执行模式", "m2");
	const command = mock.captured.command.handler({ agent: mock.agent, rawInput: "review" });
	assert.equal(command.kind, "success", command.text);
	assert.match(status(mock), /模式：REVIEW/u);
	const review = tool(mock, "submit_review");
	assert.equal(review.options.when({ agent: mock.agent }), true);
	let concluded = 0;
	const result = await review.definition.execute(
		{ findings: [{ severity: "blocker", file: "a.ts", line: 1, evidence: "missing behavior" }] },
		{ agent: mock.agent, concludeTurn: () => { concluded += 1; } }
	);
	assert.equal(result.accepted, false);
	assert.equal(concluded, 0);
	assert.match(mock.captured.section.text({ agent: mock.agent }), /自审被禁/u);
	assert.match(mock.captured.section.text({ agent: mock.agent }), /汇报/u);
	assert.match(mock.captured.guard({ agent: mock.agent, name: "read", arguments: { path: "a.ts" } }), /工具已锁定/u);
	assert.match(status(mock), /阻断等待/u);
	const blockedCommand = mock.captured.command.handler({ agent: mock.agent, rawInput: "execute" });
	assert.equal(blockedCommand.kind, "error");
	assert.match(blockedCommand.text, /阻断/u);
	send(mock, "审查", "m-self-retry");
	assert.match(mock.captured.guard({ agent: mock.agent, name: "read", arguments: { path: "a.ts" } }), /工具已锁定/u);
	await assert.rejects(() => review.definition.execute({ findings: [] }, { agent: mock.agent }), /等待用户决定|未处理阻断/u);
	send(mock, "回到规划", "m3");
	assert.match(status(mock), /模式：PLAN/u);
});

test("a requested self review records findings and keeps the draft", async () => {
	const mock = await applied();
	send(mock, "进入规划模式");
	const propose = tool(mock, "propose_plan");
	const plan = ["# Fix", "## 目标", "fix it", "## 步骤", "1. change a.ts", "## 验证方式", "node --test"].join("\n");
	await propose.definition.execute({ plan }, { agent: mock.agent });
	send(mock, "审查", "m2");
	assert.match(status(mock), /待处理审查：自审/u);
	const review = tool(mock, "review_plan");
	assert.equal(review.options.when({ agent: mock.agent }), true);
	const result = await review.definition.execute(
		{ basis: ["read a.ts"], findings: [{ severity: "warning", file: "a.ts", line: 1, evidence: "weak test" }] },
		{ agent: mock.agent }
	);
	assert.equal(result.status, "clear");
	assert.match(mock.captured.section.text({ agent: mock.agent }), /汇报/u);
	assert.match(mock.captured.guard({ agent: mock.agent, name: "read", arguments: { path: "a.ts" } }), /工具暂时锁定/u);
	send(mock, "收到", "m-next");
	assert.doesNotMatch(String(mock.captured.guard({ agent: mock.agent, name: "read", arguments: { path: "a.ts" } })), /工具暂时锁定/u);
	assert.match(status(mock), /最近审查：自审/u);
	send(mock, "进入执行模式", "m3");
	assert.match(status(mock), /模式：EXECUTE/u);
});

test("auto-self requires a self review before approval", async () => {
	const mock = await applied({ reviewMode: "auto-self" });
	send(mock, "进入规划模式");
	const propose = tool(mock, "propose_plan");
	const plan = ["# Fix", "## 目标", "fix it", "## 步骤", "1. change a.ts", "## 验证方式", "node --test"].join("\n");
	const proposed = await propose.definition.execute({ plan }, { agent: mock.agent });
	assert.match(proposed.message, /本部署要求自审/u);
	send(mock, "进入执行模式", "m2");
	assert.match(status(mock), /模式：PLAN/u);
	assert.match(status(mock), /审查尚未完成/u);
	send(mock, "忽略阻断并执行", "m3");
	assert.match(status(mock), /模式：PLAN/u);
	assert.match(status(mock), /审查尚未完成|要求先完成自审/u);
	const review = tool(mock, "review_plan");
	await review.definition.execute({ findings: [] }, { agent: mock.agent });
	send(mock, "进入执行模式", "m4");
	assert.match(status(mock), /模式：EXECUTE/u);
});

test("a blocked plan review freezes plan tools until the next user message", async () => {
	const mock = await applied();
	send(mock, "进入规划模式");
	const propose = tool(mock, "propose_plan");
	const plan = ["# Fix", "## 目标", "fix it", "## 步骤", "1. change a.ts", "## 验证方式", "node --test"].join("\n");
	await propose.definition.execute({ plan }, { agent: mock.agent });
	send(mock, "审查", "m2");
	const review = tool(mock, "review_plan");
	let concluded = 0;
	const result = await review.definition.execute(
		{ findings: [{ severity: "blocker", evidence: "unverified step" }] },
		{ agent: mock.agent, concludeTurn: () => { concluded += 1; } }
	);
	assert.equal(result.status, "blocked");
	assert.equal(concluded, 0);
	assert.match(mock.captured.section.text({ agent: mock.agent }), /汇报/u);
	assert.match(mock.captured.guard({ agent: mock.agent, name: "read", arguments: { path: "a.ts" } }), /工具已锁定/u);
	send(mock, "审查", "m-self-review-after-block");
	assert.match(mock.captured.guard({ agent: mock.agent, name: "read", arguments: { path: "a.ts" } }), /工具已锁定/u);
	await assert.rejects(() => propose.definition.execute({ plan }, { agent: mock.agent }), /等待用户决定/u);
	send(mock, "修改", "m3");
	assert.match(status(mock), /已记录修改决定/u);
});

test("the /mode execute command approves a clean draft", async () => {
	const mock = await applied();
	send(mock, "进入规划模式");
	const propose = tool(mock, "propose_plan");
	const plan = ["# Fix", "## 目标", "fix it", "## 步骤", "1. change a.ts", "## 验证方式", "node --test"].join("\n");
	await propose.definition.execute({ plan }, { agent: mock.agent });
	const command = mock.captured.command.handler({ agent: mock.agent, rawInput: "execute" });
	assert.equal(command.kind, "success", command.text);
	assert.match(status(mock), /模式：EXECUTE/u);
});

test("REVIEW→EXECUTE reuses the reviewed contract for a small fix", async () => {
	const mock = await applied();
	send(mock, "进入规划模式");
	const propose = tool(mock, "propose_plan");
	const plan = ["# Fix", "## 目标", "fix it", "## 步骤", "1. change a.ts", "## 验证方式", "node --test"].join("\n");
	await propose.definition.execute({ plan }, { agent: mock.agent });
	send(mock, "进入执行模式", "m2");
	const reviewCommand = mock.captured.command.handler({ agent: mock.agent, rawInput: "review" });
	assert.equal(reviewCommand.kind, "success", reviewCommand.text);
	const review = tool(mock, "submit_review");
	const passed = await review.definition.execute({ findings: [] }, { agent: mock.agent });
	assert.equal(passed.accepted, true);
	assert.match(mock.captured.guard({ agent: mock.agent, name: "read", arguments: { path: "a.ts" } }), /工具暂时锁定/u);
	const back = mock.captured.command.handler({ agent: mock.agent, rawInput: "execute" });
	assert.equal(back.kind, "success", back.text);
	assert.match(status(mock), /模式：EXECUTE/u);
});

test("an independent plan review spawns a reviewer and stays in PLAN", async () => {
	const mock = await applied({}, { subagents: fakeSubagents([{ severity: "warning", file: "a.ts", line: 1, evidence: "weak coverage" }]) });
	send(mock, "进入规划模式");
	const propose = tool(mock, "propose_plan");
	const plan = ["# Fix", "## 目标", "fix it", "## 步骤", "1. change a.ts", "## 验证方式", "node --test"].join("\n");
	await propose.definition.execute({ plan }, { agent: mock.agent });
	send(mock, "独立审查", "m2");
	assert.match(status(mock), /待处理审查：独立审查/u);
	send(mock, "进入执行模式", "m2b");
	assert.match(status(mock), /模式：PLAN/u);
	assert.match(status(mock), /审查尚未完成/u);
	const review = tool(mock, "review_plan");
	const result = await review.definition.execute({}, { agent: mock.agent });
	assert.equal(result.status, "clear");
	assert.equal(result.reviewer.agentId, "reviewer-1");
	assert.match(status(mock), /模式：PLAN/u);
	assert.match(status(mock), /最近审查：独立审查/u);
	send(mock, "进入执行模式", "m3");
	assert.match(status(mock), /模式：EXECUTE/u);
});

test("an independent implementation review uses the reviewer's findings", async () => {
	const mock = await applied({}, { subagents: fakeSubagents([]) });
	send(mock, "进入规划模式");
	const propose = tool(mock, "propose_plan");
	const plan = ["# Fix", "## 目标", "fix it", "## 步骤", "1. change a.ts", "## 验证方式", "node --test"].join("\n");
	await propose.definition.execute({ plan }, { agent: mock.agent });
	send(mock, "进入执行模式", "m2");
	const reviewCommand = mock.captured.command.handler({ agent: mock.agent, rawInput: "review" });
	assert.equal(reviewCommand.kind, "success", reviewCommand.text);
	send(mock, "独立审查", "m3");
	assert.match(status(mock), /待处理审查：独立审查/u);
	const review = tool(mock, "submit_review");
	const result = await review.definition.execute({}, { agent: mock.agent });
	assert.equal(result.accepted, true);
	assert.equal(result.reviewer.agentId, "reviewer-1");
	assert.match(status(mock), /最近审查：独立审查/u);
});

test("a combined review sentence records the independent request", async () => {
	const mock = await applied();
	await toExecute(mock);
	send(mock, "进入审查模式。独立审查", "m-review");
	assert.match(status(mock), /模式：REVIEW/u);
	assert.match(status(mock), /待处理审查：独立审查/u);
	const review = tool(mock, "submit_review");
	await assert.rejects(() => review.definition.execute({}, { agent: mock.agent }), /没有 subagents|无法启动独立审查员/u);
});

test("quoted examples do not switch modes or record reviews", async () => {
	const mock = await applied();
	send(mock, "我测试到“进入审查模式。独立审查”不好用", "m-quote");
	assert.match(status(mock), /模式：RESEARCH/u);
	assert.doesNotMatch(status(mock), /待处理审查/u);
	send(mock, "报告：”进入规划模式“同样只是示例", "m-quote2");
	assert.match(status(mock), /模式：RESEARCH/u);
});

test("cancel review clears a failed independent request and permits approval", async () => {
	const mock = await applied();
	send(mock, "进入规划模式", "m-plan");
	const propose = tool(mock, "propose_plan");
	await propose.definition.execute({ plan: PLAN_TEXT }, { agent: mock.agent });
	send(mock, "独立审查", "m-ind");
	assert.match(status(mock), /待处理审查：独立审查/u);
	const review = tool(mock, "review_plan");
	await assert.rejects(() => review.definition.execute({}, { agent: mock.agent }), /没有 subagents|无法启动独立审查员/u);
	assert.match(status(mock), /待处理审查：独立审查/u);
	send(mock, "取消审查", "m-cancel");
	assert.doesNotMatch(status(mock), /待处理审查/u);
	send(mock, "进入执行模式", "m-go");
	assert.match(status(mock), /模式：EXECUTE/u);
});

test("/mode off during an independent review disposes the reviewer and keeps it read-only", async () => {
	const deferred = deferredSubagents();
	const child = reviewerChild();
	const mock = await applied({}, { subagents: deferred.service }, child);
	send(mock, "进入规划模式", "m-plan");
	const propose = tool(mock, "propose_plan");
	await propose.definition.execute({ plan: PLAN_TEXT }, { agent: mock.agent });
	send(mock, "独立审查", "m-ind");
	const review = tool(mock, "review_plan");
	const pendingReview = review.definition.execute({}, { agent: mock.agent }).then(
		() => "resolved",
		(error) => `rejected:${error.message}`
	);
	await new Promise((resolve) => setTimeout(resolve, 20));
	send(mock, "退出", "m-off");
	assert.match(status(mock), /模式：OFF/u);
	assert.equal(deferred.activation.disposed >= 1, true);
	assert.match(statusOf(mock, child), /模式：RESEARCH/u);
	assert.doesNotMatch(statusOf(mock, child), /模式：OFF/u);
	deferred.resolve({ stopReason: "completed", structured: { findings: [] } });
	assert.match(await pendingReview, /rejected:.*(审查已取消|独立审查失败)/u);
	send(mock, "进入研究模式", "m-research");
	assert.match(status(mock), /模式：RESEARCH/u);
});

test("a blocker cannot be cleared by self review or an unchanged plan", async () => {
	const mock = await applied();
	send(mock, "进入规划模式", "m-plan");
	const propose = tool(mock, "propose_plan");
	await propose.definition.execute({ plan: PLAN_TEXT }, { agent: mock.agent });
	send(mock, "审查", "m-review");
	const review = tool(mock, "review_plan");
	const blocked = await review.definition.execute(
		{ findings: [{ severity: "blocker", evidence: "boom" }] },
		{ agent: mock.agent }
	);
	assert.equal(blocked.status, "blocked");
	assert.match(mock.captured.section.text({ agent: mock.agent }), /自审被禁/u);
	send(mock, "审查", "m-again");
	assert.match(mock.captured.guard({ agent: mock.agent, name: "read", arguments: { path: "a.ts" } }), /工具已锁定/u);
	await assert.rejects(() => review.definition.execute({ findings: [] }, { agent: mock.agent }), /等待用户决定|未处理阻断/u);
	send(mock, "修改", "m-revise");
	await assert.rejects(() => propose.definition.execute({ plan: PLAN_TEXT }, { agent: mock.agent }), /相同/u);
	send(mock, "进入研究模式", "m-research");
	send(mock, "进入规划模式", "m-plan2");
	await assert.rejects(() => propose.definition.execute({ plan: PLAN_TEXT }, { agent: mock.agent }), /相同/u);
	const draft = await propose.definition.execute(
		{ plan: PLAN_TEXT.replace("change a.ts", "change b.ts") },
		{ agent: mock.agent }
	);
	assert.equal(draft.status, "draft");
	assert.doesNotMatch(status(mock), /个阻断项/u);
});

test("review completion replaces the stale notice and approval keeps findings", async () => {
	const mock = await applied();
	send(mock, "进入规划模式", "m-plan");
	const propose = tool(mock, "propose_plan");
	await propose.definition.execute({ plan: PLAN_TEXT }, { agent: mock.agent });
	send(mock, "审查", "m-review");
	const review = tool(mock, "review_plan");
	const result = await review.definition.execute(
		{ findings: [{ severity: "warning", file: "a.ts", line: 1, evidence: "weak test" }] },
		{ agent: mock.agent }
	);
	assert.equal(result.status, "clear");
	assert.doesNotMatch(status(mock), /已记录自审请求/u);
	assert.match(status(mock), /自审完成/u);
	send(mock, "进入执行模式", "m-go");
	assert.match(status(mock), /模式：EXECUTE/u);
	const prompt = mock.captured.section.text({ agent: mock.agent });
	assert.match(prompt, /审查 findings/u);
	assert.match(prompt, /weak test/u);
});

test("independent review fails closed without sandbox management", async () => {
	const mock = await applied({ manageSandbox: false });
	send(mock, "进入规划模式", "m-plan");
	const propose = tool(mock, "propose_plan");
	await propose.definition.execute({ plan: PLAN_TEXT }, { agent: mock.agent });
	send(mock, "独立审查", "m-ind");
	const review = tool(mock, "review_plan");
	await assert.rejects(() => review.definition.execute({}, { agent: mock.agent }), /manageSandbox|只读沙箱/u);
});

test("submit_review without an independent request explains both paths", async () => {
	const mock = await applied();
	await toExecute(mock);
	const reviewCommand = mock.captured.command.handler({ agent: mock.agent, rawInput: "review" });
	assert.equal(reviewCommand.kind, "success", reviewCommand.text);
	const review = tool(mock, "submit_review");
	await assert.rejects(
		() => review.definition.execute({}, { agent: mock.agent }),
		/未记录独立审查请求.*自审请提交 findings/u
	);
});
