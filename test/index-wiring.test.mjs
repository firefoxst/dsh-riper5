import assert from "node:assert/strict";
import test from "node:test";
import plugin from "../lib/index.js";

/** Minimal Host mock: one root agent, no storage, no optional services. */
function harness() {
	const guardRef = { current: null };
	const handlers = new Map();
	const session = {
		id: "session-root",
		header: { cwd: "D:\\Workspace\\Demo", isSeeded: false },
		append() {}
	};
	const agent = { session };
	const inner = {
		logger: { warn() {} },
		get() {
			return undefined;
		},
		on(name, handler) {
			handlers.set(name, handler);
			return () => {};
		},
		inject(_deps, callback) {
			callback({ commands: { register: () => () => {} } });
		},
		tools: {
			guard(guard) {
				guardRef.current = guard;
				return () => {};
			},
			register() {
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
	return { ctx, guardRef, handlers, agent };
}

test("apply wires the guard that denies writes and run_code escalation in RESEARCH", async () => {
	const mock = harness();
	await plugin.apply(mock.ctx, {});
	const preStep = mock.handlers.get("agent/pre-step");
	assert.equal(typeof preStep, "function");
	const decision = await preStep({ agent: mock.agent, signal: new AbortController().signal }, async () => ({ kind: "pass" }));

	assert.equal(decision.kind, "pass");
	assert.equal(typeof mock.guardRef.current, "function");
	const guard = mock.guardRef.current;
	assert.equal(typeof guard({ agent: mock.agent, name: "write", arguments: { file_path: "a.ts" } }), "string");
	assert.equal(typeof guard({ agent: mock.agent, name: "run_code", arguments: { sandbox_permissions: "danger-full-access" } }), "string");
	assert.equal(guard({ agent: mock.agent, name: "read", arguments: { file_path: "a.ts" } }), undefined);
});
