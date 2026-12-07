import assert from "node:assert/strict";
import test from "node:test";

import {
	appendAudit,
	applyMode,
	applyNotice,
	applyPlan,
	applyPlanReview,
	applyReview,
	hasApprovedPlan,
	hasCleanDraft,
	hasPlanDraft,
	hasReviewForDraft,
	initialState,
	normalizeState
} from "../lib/state.js";

const base = "D:\\Workspace\\Demo";

function planning() {
	return applyMode(initialState(), { mode: "PLAN", planId: null, planApproved: false, contract: null, sandboxBefore: "workspace-write" });
}

test("normalizeState is total and yields the full shape", () => {
	assert.deepEqual(normalizeState(undefined), initialState());
	assert.deepEqual(normalizeState(null), initialState());
	assert.deepEqual(normalizeState("garbage"), initialState());
	assert.equal(normalizeState({ mode: 7 }).mode, null);
});

test("applyMode records the mode and the pre-engagement sandbox", () => {
	const state = applyMode(initialState(), { mode: "RESEARCH", planId: null, planApproved: false, contract: null, sandboxBefore: "workspace-write" });
	assert.equal(state.mode, "RESEARCH");
	assert.equal(state.sandboxBefore, "workspace-write");
	assert.equal(hasApprovedPlan(state), false);
});

test("a submitted plan clears the approval and keeps the plan text", () => {
	const state = applyPlan(planning(), { planId: "p1-123", hash: "abc", files: ["a.js"], text: "# plan", base });
	assert.equal(state.planId, "p1-123");
	assert.equal(state.planApproved, false);
	assert.equal(state.planText, "# plan");
	assert.deepEqual(state.contract.files, ["a.js"]);
	assert.equal(hasPlanDraft(state), true);
	assert.equal(state.blockedAt, null);
});

test("a plan without files still forms a draft with an empty contract", () => {
	const state = applyPlan(planning(), { planId: "p1", hash: "h", files: [], text: "# brief", base });
	assert.deepEqual(state.contract.files, []);
	assert.equal(hasPlanDraft(state), true);
	assert.equal(hasCleanDraft(state), true);
});

test("a plan review records its scope and reviewed plan without clearing the draft", () => {
	const draft = applyPlan(planning(), { planId: "p1", hash: "h", files: ["a.js"], text: "# plan", base });
	const reviewed = applyPlanReview(draft, {
		planId: "p1",
		hash: "h",
		findings: [{ severity: "warning", file: "a.js", line: 1, evidence: "x" }],
		blockers: 0,
		scope: "self",
		reviewer: { agentId: "self", provider: "none", model: null }
	});
	assert.equal(reviewed.planId, "p1");
	assert.equal(reviewed.reviewScope, "self");
	assert.equal(reviewed.blockers, 0);
	assert.equal(reviewed.reviewedPlanId, "p1");
	assert.equal(reviewed.reviewedHash, "h");
	assert.equal(hasReviewForDraft(reviewed), true);
	assert.equal(hasCleanDraft(reviewed), true);
});

test("a blocking plan review keeps the draft but makes it unclean", () => {
	const draft = applyPlan(planning(), { planId: "p1", hash: "h", files: ["a.js"], text: "# plan", base });
	const blocked = applyPlanReview(draft, {
		planId: "p1",
		hash: "h",
		findings: [{ severity: "blocker", file: "a.js", line: 2, evidence: "boom" }],
		blockers: 1,
		scope: "independent",
		reviewer: { agentId: "r1", provider: "spawn", model: null }
	});
	assert.equal(blocked.planId, "p1");
	assert.equal(blocked.blockers, 1);
	assert.equal(hasPlanDraft(blocked), true);
	assert.equal(hasCleanDraft(blocked), false);
	assert.equal(blocked.reviewScope, "independent");
});

test("EXECUTE carries the approval, and REVIEW binds the executed plan", () => {
	let state = applyPlan(planning(), { planId: "p1-123", hash: "abc", files: ["a.js"], text: "# plan", base });
	state = applyMode(state, { mode: "EXECUTE", planId: "p1-123", planApproved: true, contract: { files: ["a.js"], hash: "abc", base }, sandboxBefore: "workspace-write" });
	assert.equal(hasApprovedPlan(state), true);
	state = applyMode(state, { mode: "REVIEW", planId: null, planApproved: false, contract: null, sandboxBefore: "workspace-write" });
	assert.deepEqual(state.reviewOf, { planId: "p1-123", hash: "abc", files: ["a.js"], base });
	assert.equal(hasApprovedPlan(state), false);
});

test("a mode transition clears pending review, blocker wait and review coverage", () => {
	const draft = applyPlan(planning(), { planId: "p1", hash: "h", files: ["a.js"], text: "# plan", base });
	const blocked = {
		...applyPlanReview(draft, { planId: "p1", hash: "h", findings: [{ severity: "blocker", evidence: "x" }], blockers: 1, scope: "self", reviewer: null }),
		pendingReviewRequest: "independent",
		blockedAt: 123
	};
	const next = applyMode(blocked, { mode: "RESEARCH", planId: null, planApproved: false, contract: null, sandboxBefore: "workspace-write" });
	assert.equal(next.pendingReviewRequest, null);
	assert.equal(next.blockedAt, null);
	assert.equal(next.reviewedPlanId, null);
	assert.equal(next.reviewedHash, null);
	assert.equal(next.reviewScope, "self");
});

test("an implementation review records its conclusion and finding list", () => {
	const reviewOf = { planId: "p1", hash: "h", files: ["a.js"], base };
	const state = applyReview({ ...initialState(), mode: "REVIEW", reviewOf, planText: "# plan" }, {
		conclusion: "实施偏离规划",
		blockers: 1,
		planId: "p1",
		hash: "h",
		files: ["a.js"],
		base,
		findings: [{ severity: "blocker", file: "a.js", line: 9, evidence: "missing test" }],
		scope: "self",
		reviewer: { agentId: "self", provider: "none", model: null }
	});
	assert.equal(state.conclusion, "实施偏离规划");
	assert.equal(state.blockers, 1);
	assert.equal(state.reviewScope, "self");
	assert.equal(state.findings[0].file, "a.js");
});

test("OFF clears plan text, findings and the sandbox snapshot", () => {
	let state = applyPlan(planning(), { planId: "p1", hash: "h", files: ["a.js"], text: "# plan", base });
	state = applyPlanReview(state, { planId: "p1", hash: "h", findings: [{ severity: "blocker", evidence: "x" }], blockers: 1, scope: "self", reviewer: null });
	state = applyMode(state, { mode: "OFF", planId: null, planApproved: false, contract: null, sandboxBefore: null });
	assert.equal(state.mode, "OFF");
	assert.equal(state.planText, null);
	assert.equal(state.sandboxBefore, null);
	assert.deepEqual(state.findings, []);
	assert.equal(state.conclusion, null);
});

test("old records keep their findings and map unknown scopes to null", () => {
	const normalized = normalizeState({
		mode: "PLAN",
		planId: "p1",
		contract: { files: ["a.js"], hash: "h", base },
		lastFindings: [{ severity: "blocker", evidence: "x" }],
		lastReviewScope: "scoped",
		lastReviewedHash: "h"
	});
	assert.equal(normalized.findings.length, 1);
	assert.equal(normalized.reviewScope, null);
	assert.equal(normalized.pendingReviewRequest, null);
	assert.equal(normalized.blockedAt, null);
	assert.equal(normalized.reviewedPlanId, null);
});

test("new review fields normalize from a record", () => {
	const normalized = normalizeState({
		mode: "PLAN",
		pendingReviewRequest: "self",
		blockedAt: 1234,
		reviewScope: "independent",
		reviewedPlanId: "p1",
		reviewedHash: "h"
	});
	assert.equal(normalized.pendingReviewRequest, "self");
	assert.equal(normalized.blockedAt, 1234);
	assert.equal(normalized.reviewScope, "independent");
	assert.equal(normalized.reviewedPlanId, "p1");
});

test("an invalid pending review request is dropped", () => {
	assert.equal(normalizeState({ pendingReviewRequest: "sometimes" }).pendingReviewRequest, null);
	assert.equal(normalizeState({ reviewScope: "scoped" }).reviewScope, null);
});

test("the audit trail is bounded", () => {
	let state = initialState();
	for (let index = 0; index < 25; index += 1) state = appendAudit(state, { kind: "approval", index });
	assert.equal(state.audit.length, 20);
	assert.equal(state.audit.at(-1).index, 24);
});

test("a damaged record never throws and loses unsafe fields", () => {
	const damaged = normalizeState({ mode: "EXECUTE", planId: 5, planApproved: "yes", contract: { files: "x" }, blockers: -1, reviewer: {} });
	assert.equal(damaged.mode, "EXECUTE");
	assert.equal(damaged.planId, null);
	assert.equal(damaged.planApproved, false);
	assert.equal(damaged.contract, null);
	assert.equal(damaged.blockers, 0);
	assert.equal(hasApprovedPlan(damaged), false);
});

test("a non-EXECUTE transition clears the approval", () => {
	const executing = applyMode(initialState(), { mode: "EXECUTE", planId: "p1", planApproved: true, contract: { files: ["a.js"], hash: "h", base }, sandboxBefore: "workspace-write" });
	const planning = applyMode(executing, { mode: "PLAN", planId: null, planApproved: false, contract: null });
	assert.equal(planning.planId, null);
	assert.equal(planning.planApproved, false);
	assert.equal(planning.contract, null);
	assert.equal(hasApprovedPlan(planning), false);
});

test("a notice is stored and cleared by the next plan/mode", () => {
	const draft = applyPlan(planning(), { planId: "p1", hash: "h", files: ["a.js"], text: "# plan", base });
	const withNotice = applyNotice(draft, { text: "hint" });
	assert.equal(withNotice.notice, "hint");
	const next = applyPlan(planning(), { planId: "p2", hash: "h2", files: ["a.js"], text: "# plan", base });
	assert.equal(next.notice, null);
});

test("blockedHash survives mode round-trips and clears on new plan, OFF and review clear", () => {
	const draft = applyPlan(planning(), { planId: "p1", hash: "h", files: ["a.js"], text: "# plan", base });
	const blocked = applyPlanReview(draft, {
		planId: "p1",
		hash: "h",
		findings: [{ severity: "blocker", evidence: "boom" }],
		blockers: 1,
		scope: "self",
		reviewer: null
	});
	assert.equal(blocked.blockedHash, "h");
	const research = applyMode(blocked, { mode: "RESEARCH", planId: null, planApproved: false, contract: null, sandboxBefore: "workspace-write" });
	assert.equal(research.blockedHash, "h");
	const off = applyMode(research, { mode: "OFF", planId: null, planApproved: false, contract: null, sandboxBefore: null });
	assert.equal(off.blockedHash, null);
	const replanned = applyPlan(research, { planId: "p2", hash: "h2", files: ["a.js"], text: "# plan", base });
	assert.equal(replanned.blockedHash, null);
	assert.equal(replanned.blockers, 0);
});

test("implementation review blockers also record blockedHash", () => {
	const reviewOf = { planId: "p1", hash: "h", files: ["a.js"], base };
	const state = applyReview({ ...initialState(), mode: "REVIEW", reviewOf, planText: "# plan" }, {
		conclusion: "实施偏离规划",
		blockers: 1,
		planId: "p1",
		hash: "h",
		files: ["a.js"],
		base,
		findings: [{ severity: "blocker", evidence: "missing test" }],
		scope: "self",
		reviewer: null
	});
	assert.equal(state.blockedHash, "h");
	assert.equal(normalizeState({ blockedHash: "h" }).blockedHash, "h");
	assert.equal(normalizeState({ blockedHash: "" }).blockedHash, null);
});

test("review audit entries keep compact findings", () => {
	const draft = applyPlan(planning(), { planId: "p1", hash: "h", files: ["a.js"], text: "# plan", base });
	const reviewed = applyPlanReview(draft, {
		planId: "p1",
		hash: "h",
		findings: [{ severity: "warning", file: "a.js", line: 3, evidence: "weak test" }],
		blockers: 0,
		scope: "self",
		reviewer: null
	});
	const planAudit = reviewed.audit.at(-1);
	assert.equal(planAudit.kind, "plan-review");
	assert.equal(planAudit.findings.length, 1);
	assert.equal(planAudit.findings[0].evidence, "weak test");
	const reviewOf = { planId: "p1", hash: "h", files: ["a.js"], base };
	const reviewedImpl = applyReview({ ...initialState(), mode: "REVIEW", reviewOf, planText: "# plan" }, {
		conclusion: "实施与规划完全匹配",
		blockers: 0,
		planId: "p1",
		hash: "h",
		files: ["a.js"],
		base,
		findings: [{ severity: "info", evidence: "note" }],
		scope: "self",
		reviewer: null
	});
	const implAudit = reviewedImpl.audit.at(-1);
	assert.equal(implAudit.kind, "review");
	assert.equal(implAudit.findings[0].evidence, "note");
});
