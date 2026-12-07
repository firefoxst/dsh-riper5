import assert from "node:assert/strict";
import test from "node:test";
import plugin from "../lib/index.js";

/** Minimal Host mock: one root agent, no storage, optional services. */
function harness(services = {}) {
	const captured = {
		guard: null,
		tools: new Map(),
		handlers: new Map(),
		command: null,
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
	const inner = {
		logger: { warn() {} },
		get(name) {
			return services[name];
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
			section() {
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
		agents: {
			list() {
				return [agent];
			},
			get() {
				return undefined;
			},
			turnBoundaryOf() {
				return { openTurnStartSeq: null };
			}
		}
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

async function applied(config = {}, services = {}) {
	const mock = harness(services);
	await plugin.apply(mock.ctx, config);
	const preStep = mock.captured.handlers.get("agent/pre-step");
	assert.equal(typeof preStep, "function");
	const decision = await preStep({ agent: mock.agent, signal: new AbortController().signal }, async () => ({ kind: "pass" }));
	assert.equal(decision.kind, "pass");
	return mock;
}

function send(mock, text, id = "m1") {
	const handler = mock.captured.handlers.get("agent/inbox/inserted");
	assert.equal(typeof handler, "function");
	handler({ agent: mock.agent, message: { id, source: { kind: "user" }, content: [{ type: "text", text }] } });
}

function status(mock) {
	assert.equal(typeof mock.captured.command, "object");
	const result = mock.captured.command.handler({ agent: mock.agent, rawInput: "" });
	return result.text;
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

test("review entry and a self-review blocker end the turn, and 回到规划 returns to PLAN", async () => {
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
	assert.equal(concluded, 1);
	assert.match(status(mock), /阻断等待/u);
	const blockedCommand = mock.captured.command.handler({ agent: mock.agent, rawInput: "execute" });
	assert.equal(blockedCommand.kind, "error");
	assert.match(blockedCommand.text, /阻断/u);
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
	assert.equal(concluded, 1);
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
