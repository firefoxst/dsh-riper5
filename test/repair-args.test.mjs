import assert from "node:assert/strict";
import test from "node:test";
import { zstdCompressSync } from "node:zlib";
import { parseArgs, repairText, splitFrames } from "../tools/repair-session-log.mjs";

test("a single positional argument is a log file, not a scan root", () => {
	const options = parseArgs(["logs/session-1.jsonl.zstd"]);
	assert.equal(options.scan, false);
	assert.deepEqual(options.files, ["logs/session-1.jsonl.zstd"]);
	assert.equal(options.root, null);
	assert.deepEqual(options.prefixes, ["riper/"]);
	assert.equal(options.apply, false);
});

test("--scan takes exactly one optional root", () => {
	const withRoot = parseArgs(["--scan", "D:/sessions"]);
	assert.equal(withRoot.scan, true);
	assert.equal(withRoot.files.length, 0);
	assert.equal(withRoot.root, "D:/sessions");
	const withoutRoot = parseArgs(["--scan"]);
	assert.equal(withoutRoot.root, null);
	assert.throws(() => parseArgs(["--scan", "a", "b"]), /最多/u);
});

test("--prefixes consumes exactly one value and never becomes a file", () => {
	const options = parseArgs(["log.jsonl.zstd", "--prefixes", "riper/,custom/"]);
	assert.deepEqual(options.files, ["log.jsonl.zstd"]);
	assert.deepEqual(options.prefixes, ["riper/", "custom/"]);
	assert.deepEqual(parseArgs(["--prefixes=riper/"]).prefixes, ["riper/"]);
	assert.throws(() => parseArgs(["--prefixes"]), /需要一个值/u);
});

test("empty arguments, --help, and unknown flags are distinguishable", () => {
	assert.deepEqual(parseArgs([]).files, []);
	assert.equal(parseArgs([]).help, false);
	assert.equal(parseArgs(["--help"]).help, true);
	assert.throws(() => parseArgs(["--nope"]), /未知参数/u);
});

test("repairText marks matching events and keeps other lines byte-identical", () => {
	const kept = JSON.stringify({ type: "turn/end", seq: 2 });
	const text = [
		JSON.stringify({ type: "session", seq: 0 }),
		JSON.stringify({ type: "riper/mode", seq: 1, data: { mode: "PLAN" } }),
		kept,
		""
	].join("\n");
	const result = repairText(text, ["riper/"]);
	assert.equal(result.fixed, 1);
	assert.equal(result.text.split("\n")[2], kept);
	assert.equal(JSON.parse(result.text.split("\n")[1]).ignorable, true);
});

test("zstd frames survive splitFrames", () => {
	const buffer = Buffer.concat([
		zstdCompressSync(Buffer.from(`${JSON.stringify({ type: "session", seq: 0 })}\n`)),
		zstdCompressSync(Buffer.from(`${JSON.stringify({ type: "riper/mode", seq: 1 })}\n`))
	]);
	const frames = splitFrames(buffer);
	assert.equal(frames.length, 2);
	assert.equal(frames[0].start, 0);
	assert.equal(frames[1].start, frames[0].end);
});
