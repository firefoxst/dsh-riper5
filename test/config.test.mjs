import assert from "node:assert/strict";
import test from "node:test";
import { resolveConfig } from "../lib/index.js";

test("defaults are applied", () => {
	const config = resolveConfig();
	assert.equal(config.manageSandbox, true);
	assert.equal(config.strictBash, false);
	assert.equal(config.executeMode, "workspace-write");
	assert.equal(config.autoApproveText, true);
	assert.equal(config.textModeSwitch, true);
	assert.equal(config.reviewProvider, "spawn");
	assert.equal(config.reviewTimeoutMs, 600000);
	assert.equal(config.reviewPolicy, "risk");
	assert.equal(config.reviewScopedTimeoutMs, 180000);
	assert.ok(config.reviewProtectedPaths.includes("lib/index.js"));
	assert.ok(config.reviewLowRiskPaths.includes("test/"));
	assert.deepEqual(config.denyTools, []);
	assert.deepEqual(config.mcpReadOnlyTools, []);
});

test("unknown keys and non-object configs fail loudly", () => {
	assert.throws(() => resolveConfig({ nope: true }), /未知键/u);
	assert.throws(() => resolveConfig([]), /必须是对象/u);
	assert.throws(() => resolveConfig("x"), /必须是对象/u);
});

test("boolean fields and the execute mode are validated", () => {
	assert.throws(() => resolveConfig({ manageSandbox: "yes" }), /布尔值/u);
	assert.throws(() => resolveConfig({ strictBash: 1 }), /布尔值/u);
	assert.throws(() => resolveConfig({ autoApproveText: null }), /布尔值/u);
	assert.throws(() => resolveConfig({ textModeSwitch: 0 }), /布尔值/u);
	assert.throws(() => resolveConfig({ revokeRunningWork: "true" }), /布尔值/u);
	assert.throws(() => resolveConfig({ allowContextInheritingReviewer: 1 }), /布尔值/u);
	assert.throws(() => resolveConfig({ executeMode: "read-only" }), /executeMode/u);
	assert.equal(resolveConfig({ executeMode: "restore" }).executeMode, "restore");
});

test("string arrays are validated and empty entries dropped", () => {
	assert.throws(() => resolveConfig({ denyTools: "write" }), /字符串数组/u);
	assert.throws(() => resolveConfig({ denyTools: [1] }), /字符串数组/u);
	assert.deepEqual(resolveConfig({ denyTools: ["", "write"] }).denyTools, ["write"]);
	assert.deepEqual(resolveConfig({ shellTools: ["bash", ""] }).shellTools, ["bash"]);
	assert.deepEqual(resolveConfig({ denyPrefixes: ["mcp__"] }).denyPrefixes, ["mcp__"]);
});

test("review settings are validated", () => {
	assert.throws(() => resolveConfig({ reviewProvider: "  " }), /reviewProvider/u);
	assert.throws(() => resolveConfig({ reviewTimeoutMs: 0 }), /reviewTimeoutMs/u);
	assert.throws(() => resolveConfig({ reviewTimeoutMs: 1.5 }), /reviewTimeoutMs/u);
	assert.throws(() => resolveConfig({ reviewTimeoutMs: 2_147_483_648 }), /reviewTimeoutMs/u);
	assert.equal(resolveConfig({ reviewTimeoutMs: 1 }).reviewTimeoutMs, 1);
	assert.throws(() => resolveConfig({ reviewAgentPreset: "" }), /reviewAgentPreset/u);
	assert.throws(() => resolveConfig({ reviewAgentOptions: { provider: "fork", model: "m" } }), /reviewProvider 一致/u);
	assert.deepEqual(resolveConfig({ reviewAgentOptions: { provider: "spawn", model: "m" } }).reviewAgentOptions, { provider: "spawn", model: "m" });
	assert.throws(() => resolveConfig({ reviewAgentOptions: { nope: 1 } }), /未知键/u);
	assert.throws(() => resolveConfig({ reviewAgentOptions: { maxTokens: 0 } }), /maxTokens/u);
});

test("review policy and path patterns are validated", () => {
	assert.throws(() => resolveConfig({ reviewPolicy: "sometimes" }), /reviewPolicy/u);
	assert.equal(resolveConfig({ reviewPolicy: "always" }).reviewPolicy, "always");
	assert.throws(() => resolveConfig({ reviewProtectedPaths: "auth/" }), /字符串数组/u);
	assert.throws(() => resolveConfig({ reviewLowRiskPaths: [1] }), /字符串数组/u);
	assert.deepEqual(resolveConfig({ reviewProtectedPaths: ["", "auth/"] }).reviewProtectedPaths, ["auth/"]);
	assert.throws(() => resolveConfig({ reviewScopedTimeoutMs: 0 }), /reviewScopedTimeoutMs/u);
	assert.throws(() => resolveConfig({ reviewScopedTimeoutMs: 1.5 }), /reviewScopedTimeoutMs/u);
	assert.equal(resolveConfig({ reviewScopedTimeoutMs: 1 }).reviewScopedTimeoutMs, 1);
});
