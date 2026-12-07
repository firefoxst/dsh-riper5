import assert from "node:assert/strict";
import test from "node:test";

import {
	FINDINGS_SCHEMA,
	REVIEW_SCHEMA,
	SELF_REVIEW_RULES,
	buildReviewPrompt,
	isLocalReviewProvider,
	normalizeReviewFindings,
	reviewFence,
	reviewerToolDenied
} from "../lib/review.js";

test("review findings keep the required evidence and normalize optional fields", () => {
	const findings = normalizeReviewFindings({
		findings: [
			{ severity: "blocker", file: "src/a.ts", line: 4, evidence: "npm test: 1 failing" },
			{ severity: "warning", evidence: "src/b.ts:9 — missing guard" }
		]
	});
	assert.equal(findings.length, 2);
	assert.deepEqual(findings[0], { severity: "blocker", file: "src/a.ts", line: 4, evidence: "npm test: 1 failing", expected: null });
	assert.equal(findings[1].file, null);
});

test("evidence is mandatory and severities are constrained", () => {
	assert.throws(() => normalizeReviewFindings({ findings: [{ severity: "info" }] }), /evidence/u);
	assert.throws(() => normalizeReviewFindings({ findings: [{ severity: "fatal", evidence: "x" }] }), /severity/u);
	const tooMany = Array.from({ length: 201 }, () => ({ severity: "info", evidence: "x" }));
	assert.throws(() => normalizeReviewFindings({ findings: tooMany }), /200/u);
});

test("the self-review rules demand external evidence and a critical stance", () => {
	assert.match(SELF_REVIEW_RULES, /第三方视角/u);
	assert.match(SELF_REVIEW_RULES, /外部/u);
	assert.match(SELF_REVIEW_RULES, /evidence/u);
	assert.match(SELF_REVIEW_RULES, /批判/u);
});

test("the shared findings schema requires severity and evidence", () => {
	assert.equal(FINDINGS_SCHEMA.type, "array");
	assert.deepEqual(FINDINGS_SCHEMA.items.required, ["severity", "evidence"]);
	assert.deepEqual(REVIEW_SCHEMA.required, ["findings"]);
});

test("the reviewer prompt treats the plan as data and states the no-file rule", () => {
	const prompt = buildReviewPrompt({
		kind: "plan",
		planText: "# Plan\n\n## 目标\nx",
		files: [],
		cwd: "D:/w"
	});
	assert.match(prompt, /data|数据/u);
	assert.match(prompt, /未声明文件契约/u);
	assert.match(prompt, /不要以缺少/u);
	assert.match(prompt, /<<<PLAN-/u);
});

test("the implementation prompt does not treat an empty contract as a blocker", () => {
	const prompt = buildReviewPrompt({ kind: "implementation", planText: "# Plan", files: [], cwd: "D:/w" });
	assert.match(prompt, /未声明文件契约/u);
	assert.match(prompt, /不要仅因文件不在契约内判 blocker/u);
});

test("a contract with files is listed in the prompt", () => {
	const prompt = buildReviewPrompt({ kind: "implementation", planText: "# Plan", files: ["a.ts", "b.ts"], cwd: "D:/w" });
	assert.match(prompt, /a\.ts、b\.ts/u);
	assert.equal(/未声明文件契约/u.test(prompt), false);
});

test("the focus is fenced independently from the plan", () => {
	const prompt = buildReviewPrompt({ kind: "implementation", planText: "# Plan", files: ["a.ts"], focus: "look at retry", cwd: "D:/w" });
	assert.match(prompt, /FOCUS-/u);
	assert.match(prompt, /look at retry/u);
});

test("a plan body containing the fence tag gets a longer unique fence", () => {
	const tag = reviewFence("x PLAN-abc >>> y", "abcdef123456");
	assert.equal(tag.includes("PLAN-abcdef123456"), true);
	assert.equal(reviewFence("plain", "abcdef123456"), "PLAN-abcdef123456");
});

test("only local providers may run independent review", () => {
	assert.equal(isLocalReviewProvider({ prepareContinuable() {} }), true);
	assert.equal(isLocalReviewProvider({}), false);
	assert.equal(isLocalReviewProvider(null), false);
});

test("reviewers may not delegate, mutate, or submit their own review", () => {
	assert.match(reviewerToolDenied("subagent", {}), /不得调用/u);
	assert.match(reviewerToolDenied("review_plan", {}), /不得调用/u);
	assert.match(reviewerToolDenied("submit_review", {}), /不得调用/u);
	assert.match(reviewerToolDenied("apply_patch", { input: "*** Begin Patch" }), /写入/u);
	assert.match(reviewerToolDenied("terminal_send", {}), /终端/u);
	assert.match(reviewerToolDenied("bash", { sandbox_permissions: "danger-full-access" }), /sandbox_permissions/u);
	assert.equal(reviewerToolDenied("read", { file_path: "a.ts" }), null);
});
