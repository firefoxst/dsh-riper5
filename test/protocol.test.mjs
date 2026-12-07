import assert from "node:assert/strict";
import test from "node:test";
const cwd = "D:\\Workspace\\Demo";

import {
	allowedNext,
	canTransition,
	childInheritedMode,
	contractAllows,
	createPlanId,
	detectModeIntent,
	effectiveCwdOf,
	isApprovalCommand,
	isApprovalOverride,
	isBlockedDecision,
	isCancelReviewRequest,
	isDescendantSession,
	isIndependentReviewRequest,
	isMutatingInvocation,
	isOffCommand,
	isSeededFork,
	isSelfReviewRequest,
	isSubagentSession,
	ownedJobRows,
	parentSessionIdOf,
	parseFileTokens,
	validatePlan,
	withinRoot
} from "../lib/protocol.js";

const fence = String.fromCharCode(96).repeat(3);

function plan(lines) {
	return lines.join("\n");
}

test("a plan with the required sections yields its contract and steps", () => {
	const text = plan([
		"# Fix the plugin",
		"## 目标",
		"Make the gate predictable.",
		"## 步骤",
		"1. change protocol.js",
		"2. run tests",
		"## 验证方式",
		"node --test",
		"[更改规划]",
		"- 文件：lib/protocol.js"
	]);
	const result = validatePlan(text);
	assert.deepEqual(result.files, ["lib/protocol.js"]);
	assert.match(result.hash, /^[0-9a-f]{64}$/);
});

test("a plan without file lines is accepted with an empty contract", () => {
	const text = plan([
		"# Write the brief",
		"## 目标",
		"Draft a one-page brief.",
		"## 步骤",
		"1. outline",
		"2. review",
		"## 验证方式",
		"通读并核对引用"
	]);
	assert.deepEqual(validatePlan(text).files, []);
});

test("fenced examples do not become contract files or steps", () => {
	const text = plan([
		"# Fix the plugin",
		"## 目标",
		"Keep examples out of the contract.",
		"## 步骤",
		"1. do the work",
		fence + "text",
		"- 文件：evil.ts",
		"1. fake step",
		fence,
		"2. verify",
		"## 验证方式",
		"node --test",
		"[更改规划]",
		"- 文件：a.ts"
	]);
	const result = validatePlan(text);
	assert.deepEqual(result.files, ["a.ts"]);
});

test("a file line outside the change block is rejected", () => {
	const text = plan([
		"# Fix the plugin",
		"## 目标",
		"Reject misplaced file lines.",
		"## 步骤",
		"1. do the work",
		"## 验证方式",
		"- 文件：b.ts",
		"[更改规划]",
		"- 文件：a.ts"
	]);
	assert.throws(() => validatePlan(text), /\[更改规划\]/u);
});

test("missing goal, steps, or verification sections are rejected", () => {
	const base = ["# Plan", "## 步骤", "1. do", "## 验证方式", "check", "[更改规划]", "- 文件：a.ts"];
	assert.throws(() => validatePlan(base.join("\n")), /## 目标/u);
	const noSteps = ["# Plan", "## 目标", "goal", "## 验证方式", "check", "[更改规划]", "- 文件：a.ts"];
	assert.throws(() => validatePlan(noSteps.join("\n")), /## 步骤/u);
	const noVerify = ["# Plan", "## 目标", "goal", "## 步骤", "1. do", "[更改规划]", "- 文件：a.ts"];
	assert.throws(() => validatePlan(noVerify.join("\n")), /## 验证方式/u);
});

test("backticked and plain file tokens are both kept", () => {
	assert.deepEqual(parseFileTokens("`a.ts`、b.ts"), ["a.ts", "b.ts"]);
	assert.deepEqual(parseFileTokens("a.ts、b.ts"), ["a.ts", "b.ts"]);
	assert.deepEqual(parseFileTokens("`a.ts`"), ["a.ts"]);
});

test("withinRoot keeps contract warnings inside the workspace", () => {
	assert.equal(withinRoot("src/app.ts", cwd, cwd), true);
	assert.equal(withinRoot(`${cwd}\\src\\app.ts`, cwd, cwd), true);
	assert.equal(withinRoot("D:\\Other\\app.ts", cwd, cwd), false);
	assert.equal(withinRoot(`${cwd}\\..\\src`, cwd, cwd), false);
	assert.equal(withinRoot(`${cwd.toUpperCase()}\\src\\app.ts`, cwd, cwd), process.platform === "win32");
});

test("createPlanId keeps the plan id shape and its minting time", () => {
	const now = Date.UTC(2026, 0, 1);
	const hash = "0123456789abcdef".repeat(4);
	assert.match(createPlanId(hash, now), /^riper-[0-9a-f]{12}-[0-9a-z]+$/u);
	assert.equal(createPlanId(hash, now), `riper-0123456789ab-${now.toString(36)}`);
});

test("contract matching folds case on Windows", () => {
	const allowed = contractAllows({ files: ["src/app.ts"], base: cwd }, "SRC/App.ts", cwd);
	assert.equal(allowed, process.platform === "win32");
	assert.equal(contractAllows({ files: ["src/app.ts"], base: cwd }, "src/other.ts", cwd), false);
});

test("an empty contract never allows a write", () => {
	assert.equal(contractAllows({ files: [], base: cwd }, "a.ts", cwd), false);
});

test("contract declared paths use the approval base, not the current cwd", () => {
	const base = "D:\\Workspace\\demo";
	const later = "D:\\Workspace\\demo\\sub";
	assert.equal(contractAllows({ files: ["a.ts"], base }, "a.ts", base), true);
	assert.equal(contractAllows({ files: ["a.ts"], base }, "D:\\Workspace\\demo\\a.ts", later), true);
	assert.equal(contractAllows({ files: ["a.ts"], base }, "a.ts", later), false);
	assert.equal(contractAllows({ files: ["a.ts"] }, "a.ts", base), false);
});

test("mutating invocations distinguish str_replace_editor view from writes", () => {
	assert.equal(isMutatingInvocation("write", { file_path: "a.ts" }), true);
	assert.equal(isMutatingInvocation("str_replace_editor", { command: "view", path: "a.ts" }), false);
	assert.equal(isMutatingInvocation("str_replace_editor", { command: "create", path: "a.ts" }), true);
	assert.equal(isMutatingInvocation("str_replace_editor", { path: "a.ts" }), true);
	assert.equal(isMutatingInvocation("read", {}), false);
});

test("subagent headers expose parent and seeded-fork markers", () => {
	assert.equal(isSubagentSession({ origin: "subagent", parentSession: "root" }), true);
	assert.equal(isSubagentSession({}), false);
	assert.equal(parentSessionIdOf({ header: { parentSession: "root" } }), "root");
	assert.equal(parentSessionIdOf({ header: {} }), null);
	assert.equal(isSeededFork({ isSeeded: true }), true);
	assert.equal(isSeededFork({}), false);
	assert.equal(childInheritedMode("EXECUTE"), "RESEARCH");
	assert.equal(childInheritedMode("PLAN"), "PLAN");
	assert.equal(childInheritedMode("OFF"), "RESEARCH");
	assert.equal(childInheritedMode(null), "RESEARCH");
	assert.equal(childInheritedMode("garbage"), "RESEARCH");
});

test("descendant detection walks parentSession and stops at seeded forks", () => {
	const headers = new Map([
		["root", {}],
		["child", { parentSession: "root" }],
		["grand", { parentSession: "child" }],
		["fork", { parentSession: "root", isSeeded: true }],
		["forkChild", { parentSession: "fork" }]
	]);
	assert.equal(isDescendantSession({ header: headers.get("child") }, "root", headers), true);
	assert.equal(isDescendantSession({ header: headers.get("grand") }, "root", headers), true);
	assert.equal(isDescendantSession({ header: headers.get("fork") }, "root", headers), false);
	assert.equal(isDescendantSession({ header: headers.get("forkChild") }, "root", headers), false);
	assert.equal(isDescendantSession({ header: headers.get("child") }, "other", headers), false);
});

test("owned job rows exclude unowned host jobs", () => {
	assert.deepEqual(ownedJobRows([{ id: "a", owner: "s1" }, { id: "b" }, { id: "c", owner: "s2" }], "s1").map((row) => row.id), ["a"]);
	assert.deepEqual(ownedJobRows(null, "s1"), []);
});

test("a verification section written as a fenced command block still counts", () => {
	const text = plan([
		"# Fix the plugin",
		"## 目标",
		"Keep the plan valid.",
		"## 步骤",
		"1. do the work",
		"## 验证方式",
		fence + "bash",
		"node --test",
		fence,
		"[更改规划]",
		"- 文件：a.ts"
	]);
	assert.deepEqual(validatePlan(text).files, ["a.ts"]);
});

test("a change block does not lend content to an empty goal section", () => {
	const text = plan([
		"# Fix the plugin",
		"## 目标",
		"[更改规划]",
		"- 文件：a.ts",
		"## 步骤",
		"1. do the work",
		"## 验证方式",
		"node --test"
	]);
	assert.throws(() => validatePlan(text), /## 目标/u);
});

test("steps restarting at 1 are rejected", () => {
	const text = plan([
		"# Plan",
		"## 目标",
		"goal",
		"## 步骤",
		"1. first",
		"2. second",
		"1. restarted",
		"## 验证方式",
		"check",
		"[更改规划]",
		"- 文件：a.ts"
	]);
	assert.throws(() => validatePlan(text), /连续/u);
});

test("an indented sub-list is not counted as a top-level step", () => {
	const text = plan([
		"# Plan",
		"## 目标",
		"goal",
		"## 步骤",
		"1. install the dependency",
		"   1. run the installer",
		"   2. confirm the version",
		"2. run the tests",
		"## 验证方式",
		"check",
		"[更改规划]",
		"- 文件：a.ts"
	]);
	assert.deepEqual(validatePlan(text).files, ["a.ts"]);
});

test("the change marker may be written as a heading", () => {
	const text = plan([
		"# Plan",
		"## 目标",
		"goal",
		"## 步骤",
		"1. do the work",
		"## 验证方式",
		"check",
		"## [更改规划]",
		"- 文件：a.ts"
	]);
	assert.deepEqual(validatePlan(text).files, ["a.ts"]);
});

test("the change marker may end with a colon", () => {
	const text = plan([
		"# Plan",
		"## 目标",
		"goal",
		"## 步骤",
		"1. do the work",
		"## 验证方式",
		"check",
		"[更改规划]：",
		"- 文件：a.ts"
	]);
	assert.deepEqual(validatePlan(text).files, ["a.ts"]);
});

test("an inline annotation is stripped from a file token", () => {
	assert.deepEqual(parseFileTokens("src/a.ts（新建）、src/b.ts"), ["src/a.ts", "src/b.ts"]);
	assert.deepEqual(parseFileTokens("src/a.ts (generated)"), ["src/a.ts"]);
});

test("a file line before the first heading is still rejected", () => {
	const text = plan([
		"# Plan",
		"- 文件：a.ts",
		"## 目标",
		"goal",
		"## 步骤",
		"1. do the work",
		"## 验证方式",
		"check",
		"[更改规划]",
		"- 文件：b.ts"
	]);
	assert.throws(() => validatePlan(text), /更改规划/u);
});

test("file lines under steps form the contract without a change block", () => {
	const text = plan([
		"# Plan",
		"## 目标",
		"goal",
		"## 步骤",
		"1. 改 a.ts",
		"- 文件：a.ts",
		"2. 改 b.ts",
		"- 文件：b.ts",
		"## 验证方式",
		"check"
	]);
	assert.deepEqual(validatePlan(text).files, ["a.ts", "b.ts"]);
});

test("file lines in both places merge into one contract", () => {
	const text = plan([
		"# Plan",
		"## 目标",
		"goal",
		"## 步骤",
		"1. 改 a.ts",
		"- 文件：a.ts",
		"## 验证方式",
		"check",
		"[更改规划]",
		"- 文件：b.ts",
		"- 文件：a.ts"
	]);
	assert.deepEqual(validatePlan(text).files, ["a.ts", "b.ts"]);
});

test("a file line in the goal section is still rejected", () => {
	const text = plan([
		"# Plan",
		"## 目标",
		"- 文件：a.ts",
		"goal",
		"## 步骤",
		"1. do the work",
		"## 验证方式",
		"check"
	]);
	assert.throws(() => validatePlan(text), /步骤/u);
});

test("mode intents accept natural trigger forms", () => {
	assert.deepEqual(detectModeIntent("mode plan"), { target: "PLAN" });
	assert.deepEqual(detectModeIntent("/mode research"), { target: "RESEARCH" });
	assert.deepEqual(detectModeIntent("进入规划模式"), { target: "PLAN" });
	assert.deepEqual(detectModeIntent("进入规划模式，规划之前先看 X"), { target: "PLAN" });
	assert.deepEqual(detectModeIntent("先做 X，然后进入执行模式"), { target: "EXECUTE" });
	assert.deepEqual(detectModeIntent("切到研究模式"), { target: "RESEARCH" });
	assert.deepEqual(detectModeIntent("切到创新模式"), { target: "INNOVATE" });
	assert.deepEqual(detectModeIntent("进入审查模式"), { target: "REVIEW" });
	assert.deepEqual(detectModeIntent("进入关闭模式"), { target: "OFF" });
	assert.deepEqual(detectModeIntent("进入规划模式后呢？"), { target: "PLAN" });
});

test("mode intents ignore negations, code, quotes and plain mentions", () => {
	assert.equal(detectModeIntent("不要进入执行模式"), null);
	assert.equal(detectModeIntent("还没准备好进入执行模式"), null);
	assert.equal(detectModeIntent(fence + "\n进入执行模式\n" + fence), null);
	assert.equal(detectModeIntent("`进入执行模式`"), null);
	assert.equal(detectModeIntent("> 进入执行模式"), null);
	assert.equal(detectModeIntent("引号里的“进入执行模式”不触发"), null);
	assert.equal(detectModeIntent("反向引号”进入审查模式“不触发"), null);
	assert.equal(detectModeIntent("“进入规划模式”"), null);
	assert.equal(detectModeIntent("退出这个目录"), null);
	assert.equal(detectModeIntent("开始执行计划"), null);
	assert.equal(detectModeIntent("继续"), null);
});

test("conditional wording blocks an immediate switch", () => {
	assert.deepEqual(detectModeIntent("等测试通过后再进入执行模式"), { target: "EXECUTE", reason: "conditional" });
	assert.deepEqual(detectModeIntent("如果没问题就进入执行模式"), { target: "EXECUTE", reason: "conditional" });
	assert.deepEqual(detectModeIntent("测试通过后进入执行模式"), { target: "EXECUTE", reason: "conditional" });
	assert.deepEqual(detectModeIntent("明天再进入执行模式"), { target: "EXECUTE", reason: "conditional" });
	assert.deepEqual(detectModeIntent("修订后进入执行模式"), { target: "EXECUTE", reason: "conditional" });
	assert.equal(isApprovalCommand("修订后进入执行模式"), false);
});

test("two distinct targets block the switch", () => {
	assert.deepEqual(detectModeIntent("先进入规划模式，再进入执行模式"), { target: null, reason: "multiple" });
});

test("approval commands are strict and conditional-safe", () => {
	assert.equal(isApprovalCommand("进入执行模式"), true);
	assert.equal(isApprovalCommand("进入执行模式，按计划改 A"), true);
	assert.equal(isApprovalCommand("先做 X，然后进入执行模式"), true);
	assert.equal(isApprovalCommand("批准执行"), true);
	assert.equal(isApprovalCommand("同意"), false);
	assert.equal(isApprovalCommand("可以"), false);
	assert.equal(isApprovalCommand("批准"), false);
	assert.equal(isApprovalCommand("我觉得进入执行模式比较好"), false);
	assert.equal(isApprovalCommand("进入执行模式吗？"), false);
	assert.equal(isApprovalCommand("等测试通过后再进入执行模式"), false);
	assert.equal(isApprovalCommand("如果没问题就进入执行模式"), false);
	assert.equal(isApprovalCommand("测试通过后进入执行模式"), false);
	assert.equal(isApprovalCommand("然后进入执行模式"), true);
	assert.equal(isApprovalCommand("最后进入执行模式"), true);
	assert.equal(isApprovalCommand("随后进入执行模式"), true);
	assert.equal(isApprovalCommand("不同意，进入执行模式"), false);
});

test("review, override and blocked-decision commands are exact", () => {
	assert.equal(isApprovalOverride("忽略阻断并执行"), true);
	assert.equal(isApprovalOverride("忽略阻断并执行吧"), false);
	assert.equal(isOffCommand("退出"), true);
	assert.equal(isOffCommand("关闭"), true);
	assert.equal(isOffCommand("退出这个目录"), false);
	assert.equal(isSelfReviewRequest("审查"), true);
	assert.equal(isSelfReviewRequest("自审"), true);
	assert.equal(isSelfReviewRequest("审查一下"), false);
	assert.equal(isIndependentReviewRequest("独立审查"), true);
	assert.equal(isIndependentReviewRequest("用独立审查员"), true);
	assert.equal(isIndependentReviewRequest("独立审查一下"), false);
	assert.equal(isIndependentReviewRequest("进入审查模式。独立审查"), true);
	assert.equal(isIndependentReviewRequest("先做 X，然后独立审查"), true);
	assert.equal(isIndependentReviewRequest("不要独立审查"), false);
	assert.equal(isIndependentReviewRequest("“独立审查”"), false);
	assert.equal(isIndependentReviewRequest("“进入审查模式。独立审查”"), false);
	assert.equal(isSelfReviewRequest("进入规划模式。审查"), true);
	assert.equal(isSelfReviewRequest("进入审查模式。审查计划"), true);
	assert.equal(isSelfReviewRequest("进入审查模式"), false);
	assert.equal(isCancelReviewRequest("取消审查"), true);
	assert.equal(isCancelReviewRequest("进入审查模式。取消审查"), true);
	assert.equal(isCancelReviewRequest("取消审查一下"), false);
	assert.equal(isBlockedDecision("修改"), "revise");
	assert.equal(isBlockedDecision("取消计划"), "cancel");
	assert.equal(isBlockedDecision("回到规划"), "replan");
	assert.equal(isBlockedDecision("忽略并留在审查"), "ignore");
	assert.equal(isBlockedDecision("修改代码"), null);
});

test("the transition matrix keeps rework back-edges", () => {
	assert.equal(canTransition("RESEARCH", "PLAN"), true);
	assert.equal(canTransition("RESEARCH", "EXECUTE"), false);
	assert.equal(canTransition("PLAN", "EXECUTE"), true);
	assert.equal(canTransition("EXECUTE", "PLAN"), true);
	assert.equal(canTransition("EXECUTE", "REVIEW"), true);
	assert.equal(canTransition("REVIEW", "PLAN"), true);
	assert.equal(canTransition("REVIEW", "EXECUTE"), true);
	assert.equal(canTransition("REVIEW", "RESEARCH"), false);
	assert.equal(canTransition("OFF", "RESEARCH"), true);
	assert.equal(canTransition("OFF", "PLAN"), false);
	assert.equal(canTransition(null, "RESEARCH"), true);
	assert.equal(canTransition("RESEARCH", "OFF"), true);
	assert.deepEqual(allowedNext("PLAN"), ["RESEARCH", "INNOVATE", "EXECUTE"]);
	assert.deepEqual(allowedNext("REVIEW"), ["PLAN", "EXECUTE"]);
});

test("effectiveCwdOf prefers the working-directory service and falls back", () => {
	const session = { header: { cwd: "D:/orig" } };
	assert.equal(effectiveCwdOf(session, { get: () => "D:/work/sub" }, "D:/workspace"), "D:/work/sub");
	assert.equal(effectiveCwdOf(session, { get: () => { throw new Error("closed"); } }, "D:/workspace"), "D:/orig");
	assert.equal(effectiveCwdOf(session, undefined, "D:/workspace"), "D:/orig");
	assert.equal(effectiveCwdOf({}, undefined, "D:/workspace"), "D:/workspace");
	assert.equal(effectiveCwdOf({}, undefined, ""), process.cwd());
});
