import assert from "node:assert/strict";
import test from "node:test";
import {
	appendAudit,
	applyMode,
	applyNotice,
	applyPlan,
	applyPlanReview,
	applyReview,
	compactFindings,
	hasApprovedPlan,
	hasDraftPlan,
	initialState,
	normalizeState,
	shouldReviewPlan
} from "../lib/state.js";

const base = "D:\\Workspace\\Demo";

test("normalizeState is total and yields the full shape", () => {
	assert.deepEqual(normalizeState(undefined), initialState());
	assert.deepEqual(normalizeState(null), initialState());
	assert.deepEqual(normalizeState("garbage"), initialState());
	assert.equal(normalizeState({ mode: 7 }).mode, null);
});

test("a fresh mode transition records the mode and the pre-engagement sandbox", () => {
	const state = applyMode(initialState(), { mode: "RESEARCH", planId: null, planApproved: false, contract: null, sandboxBefore: "workspace-write" });
	assert.equal(state.mode, "RESEARCH");
	assert.equal(state.sandboxBefore, "workspace-write");
	assert.equal(hasApprovedPlan(state), false);
});

test("a submitted plan clears the approval and keeps the plan text", () => {
	const state = applyPlan(initialState(), { planId: "p1-123", hash: "abc", files: ["a.js"], text: "# plan", base });
	assert.equal(state.planId, "p1-123");
	assert.equal(state.planApproved, false);
	assert.deepEqual(state.contract, { files: ["a.js"], hash: "abc", base });
	assert.equal(state.planText, "# plan");
});

test("EXECUTE carries the approval, and REVIEW binds the executed plan", () => {
	let state = applyPlan(initialState(), { planId: "p1-123", hash: "abc", files: ["a.js"], text: "# plan", base });
	state = applyMode(state, { mode: "EXECUTE", planId: "p1-123", planApproved: true, contract: { files: ["a.js"], hash: "abc", base }, sandboxBefore: "workspace-write" });
	assert.equal(hasApprovedPlan(state), true);
	state = applyMode(state, { mode: "REVIEW", planId: null, planApproved: false, contract: null, sandboxBefore: "workspace-write" });
	assert.deepEqual(state.reviewOf, { planId: "p1-123", hash: "abc", files: ["a.js"], base });
	assert.equal(hasApprovedPlan(state), false);
});

test("a review records the blockers and the reviewer", () => {
	const state = applyReview(applyMode(initialState(), { mode: "REVIEW" }), {
		conclusion: "实施偏离规划",
		blockers: 2,
		planId: "p1-123",
		hash: "abc",
		files: ["a.js"],
		reviewer: { agentId: "agent-9", provider: "spawn", model: "m" }
	});
	assert.equal(state.blockers, 2);
	assert.equal(state.reviewer.agentId, "agent-9");
	assert.deepEqual(state.reviewOf.files, ["a.js"]);
});

test("OFF drops the sandbox snapshot and the plan text but keeps the last review", () => {
	const reviewed = applyReview(initialState(), { blockers: 2, conclusion: "实施偏离规划", planId: "p1", hash: "h", files: ["a.js"], reviewer: null });
	const off = applyMode({ ...reviewed, planText: "# plan", sandboxBefore: "workspace-write" }, { mode: "OFF", planId: null, planApproved: false, contract: null, sandboxBefore: null });
	assert.equal(off.mode, "OFF");
	assert.equal(off.sandboxBefore, null);
	assert.equal(off.planText, null);
	assert.equal(off.blockers, 2);
});

test("the audit trail is bounded", () => {
	let state = initialState();
	for (let index = 0; index < 25; index += 1) state = appendAudit(state, { kind: "approval", index });
	assert.equal(state.audit.length, 20);
	assert.equal(state.audit.at(-1).index, 24);
	assert.ok(Number.isSafeInteger(state.audit.at(-1).at));
});

test("a stored record round-trips through the record schema", () => {
	const state = applyReview(applyPlan(initialState(), { planId: "p1", hash: "h", files: ["a.js"], text: "# plan", base }), { blockers: 1, conclusion: "实施偏离规划", planId: "p1", hash: "h", files: ["a.js"], reviewer: { agentId: "a", provider: "spawn", model: null } });
	assert.deepEqual(normalizeState(JSON.parse(JSON.stringify(state))), state);
});

test("a damaged record degrades to a usable state instead of throwing", () => {
	const damaged = normalizeState({ mode: "EXECUTE", planId: 5, planApproved: "yes", contract: { files: "x" }, blockers: -1, reviewer: {} });
	assert.equal(damaged.mode, "EXECUTE");
	assert.equal(damaged.planId, null);
	assert.equal(damaged.planApproved, false);
	assert.equal(damaged.contract, null);
	assert.equal(damaged.blockers, 0);
	assert.equal(damaged.reviewer, null);
	assert.equal(hasApprovedPlan(damaged), false);
});

test("entering PLAN starts a fresh review engagement", () => {
	const executing = applyMode(initialState(), { mode: "EXECUTE", planId: "p1", planApproved: true, contract: { files: ["a.js"], hash: "h", base }, sandboxBefore: "workspace-write" });
	const planning = applyMode({ ...executing, lastReviewedHash: "h", lastReviewScope: "independent", lastReviewedBase: base }, { mode: "PLAN", planId: null, planApproved: false, contract: null });
	assert.equal(planning.lastReviewedHash, null);
	assert.equal(planning.lastReviewScope, null);
	assert.equal(planning.lastReviewedBase, null);
	assert.equal(shouldReviewPlan(planning, "h", "independent", base), true);
	assert.equal(hasApprovedPlan(planning), false);
});

test("a reviewed plan body skips its next review until the text changes", () => {
	const reviewed = applyPlanReview(initialState(), { hash: "abc", findings: [], blockers: 0, reviewer: null, accepted: true, scope: "independent", base });
	assert.equal(reviewed.lastReviewedHash, "abc");
	assert.equal(reviewed.lastReviewScope, "independent");
	assert.equal(reviewed.lastReviewedBase, base);
	assert.equal(shouldReviewPlan(reviewed, "abc", "independent", base), false);
	assert.equal(shouldReviewPlan(reviewed, "def", "independent", base), true);
	assert.equal(shouldReviewPlan(reviewed, "abc", "scoped", base), true);
	assert.equal(shouldReviewPlan(reviewed, "abc", "independent", "D:\\Other"), true);
	const submitted = applyPlan(initialState(), { planId: "p1", hash: "abc", files: ["a.js"], text: "# plan", base });
	assert.equal(submitted.lastReviewedHash, null);
	assert.equal(shouldReviewPlan(submitted, "abc", "scoped", base), true);
});

test("a blocked plan body is reviewed again when resubmitted", () => {
	const blocked = applyPlanReview(initialState(), {
		hash: "abc",
		findings: [{ severity: "blocker", file: "a.js", line: 1, evidence: "test" }],
		blockers: 1,
		reviewer: null,
		accepted: false,
		scope: "independent",
		base
	});
	assert.equal(blocked.lastReviewedHash, null);
	assert.equal(shouldReviewPlan(blocked, "abc", "independent", base), true);
});

test("a submitted unapproved plan is a draft that /mode execute may approve", () => {
	const draft = applyPlan(initialState(), { planId: "p1", hash: "h", files: ["a.js"], text: "# plan", base });
	assert.equal(hasDraftPlan({ ...draft, mode: "PLAN" }), true);
	assert.equal(hasDraftPlan(initialState()), false);
	assert.equal(hasDraftPlan({ ...draft, mode: "PLAN", contract: null }), false);
	assert.equal(hasDraftPlan({ ...draft, mode: "PLAN", planApproved: true }), false);
	assert.equal(hasDraftPlan({ ...draft, mode: "EXECUTE", planApproved: true }), false);
});

test("a non-EXECUTE transition clears the approval", () => {
	const executing = applyMode(initialState(), { mode: "EXECUTE", planId: "p1", planApproved: true, contract: { files: ["a.js"], hash: "h", base } });
	const planning = applyMode(executing, { mode: "PLAN", planId: null, planApproved: false, contract: null });
	assert.equal(planning.planId, null);
	assert.equal(planning.planApproved, false);
	assert.equal(planning.contract, null);
	assert.equal(hasApprovedPlan(planning), false);
});

test("plan reviews keep bounded findings and a compact audit entry", () => {
	const findings = [
		{ severity: "blocker", file: "a.js", line: 3, evidence: "node --test" },
		{ severity: "info", file: "b.js", evidence: "read b.js:1" }
	];
	const state = applyPlanReview(initialState(), { hash: "h", findings, blockers: 1, reviewer: { agentId: "a", provider: "spawn", model: "m" }, accepted: false });
	assert.equal(state.lastReviewKind, "plan");
	assert.equal(state.blockers, 1);
	assert.equal(state.lastFindings.length, 2);
	assert.equal(state.lastFindings[0].severity, "blocker");
	assert.equal(state.audit.at(-1).kind, "plan-review");
	assert.equal(state.audit.at(-1).findings, undefined);
});

test("implementation reviews replace findings and append a review audit entry", () => {
	const state = applyReview(initialState(), {
		conclusion: "实施偏离规划",
		blockers: 1,
		planId: "p1",
		hash: "h",
		files: ["a.js"],
		findings: [{ severity: "blocker", file: "a.js", line: 1, evidence: "test" }],
		reviewer: { agentId: "r", provider: "spawn", model: null }
	});
	assert.equal(state.lastReviewKind, "implementation");
	assert.equal(state.lastFindings.length, 1);
	assert.equal(state.audit.at(-1).kind, "review");
});

test("notices are stored, cleared by any mode change, and cleared on a new plan", () => {
	const noticed = applyNotice(initialState(), { text: "上一条消息已被消费" });
	assert.equal(noticed.notice, "上一条消息已被消费");
	const modeChanged = applyMode(noticed, { mode: "RESEARCH" });
	assert.equal(modeChanged.notice, null);
	const planned = applyPlan(modeChanged, { planId: "p1", hash: "h", files: ["a.js"], text: "# plan", base });
	assert.equal(planned.notice, null);
});

test("compactFindings caps the list, keeps blockers first, and truncates evidence", () => {
	const findings = Array.from({ length: 25 }, (_, index) => ({ severity: index === 24 ? "blocker" : "info", file: `f${index}.js`, evidence: "x".repeat(600) }));
	const compact = compactFindings(findings);
	assert.equal(compact.length, 20);
	assert.equal(compact[0].severity, "blocker");
	assert.equal(compact[0].evidence.length, 500);
});

test("normalizeState keeps lastReviewedHash and the notice", () => {
	const reviewed = applyPlanReview(initialState(), { hash: "abc", findings: [], blockers: 0, reviewer: null, accepted: true });
	const state = applyNotice(applyPlan(reviewed, { planId: "p1-123", hash: "abc", files: ["a.js"], text: "# plan", base }), { text: "hint" });
	const restored = normalizeState(JSON.parse(JSON.stringify(state)));
	assert.deepEqual(restored, state);
	assert.equal(restored.lastReviewedHash, "abc");
});


test("legacy records carrying approvedAt normalize without any clock", () => {
	const normalized = normalizeState({ mode: "EXECUTE", planApproved: true, planId: "p1", contract: { files: ["a.js"], hash: "h", base }, approvedAt: 1 });
	assert.equal("approvedAt" in normalized, false);
	assert.equal(hasApprovedPlan(normalized), true);
});

test("a plan review with a blocker invalidates the previous draft", () => {
	const draft = applyPlan(initialState(), { planId: "p1", hash: "h1", files: ["a.ts"], text: "# A", base });
	const blocked = applyPlanReview({ ...draft, mode: "PLAN" }, {
		hash: "h2",
		findings: [{ severity: "blocker", file: "a.ts", evidence: "x" }],
		blockers: 1,
		reviewer: null,
		accepted: false
	});
	assert.equal(blocked.planId, null);
	assert.equal(blocked.planApproved, false);
	assert.equal(blocked.contract, null);
	assert.equal(hasDraftPlan(blocked), false);
});

test("contracts without a base are invalidated on load", () => {
	const executing = normalizeState({ mode: "EXECUTE", planApproved: true, planId: "p1", contract: { files: ["a.js"], hash: "h" } });
	assert.equal(executing.contract, null);
	assert.equal(hasApprovedPlan(executing), false);
	const planning = normalizeState({ mode: "PLAN", planId: "p1", contract: { files: ["a.js"], hash: "h" } });
	assert.equal(planning.contract, null);
	assert.equal(hasDraftPlan(planning), false);
});

test("legacy records without review scope or base are reviewed again", () => {
	const normalized = normalizeState({ mode: "PLAN", lastReviewedHash: "h", lastFindings: [] });
	assert.equal(normalized.lastReviewScope, null);
	assert.equal(normalized.lastReviewedBase, null);
	assert.equal(shouldReviewPlan(normalized, "h", "independent", base), true);
});

test("implementation reviews keep their tier and contract base", () => {
	const state = applyReview(initialState(), {
		conclusion: "实施与规划完全匹配",
		blockers: 0,
		planId: "p1",
		hash: "h",
		files: ["a.js"],
		base,
		findings: [],
		reviewer: { agentId: "r", provider: "spawn", model: null },
		scope: "scoped"
	});
	assert.equal(state.lastReviewScope, "scoped");
	assert.equal(state.reviewOf.base, base);
	assert.equal(state.audit.at(-1).scope, "scoped");
});