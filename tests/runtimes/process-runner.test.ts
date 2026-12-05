import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runRuntime, runnerTimers } from "../../src/runtimes/process-runner.js";
import { DEFAULT_USAGE_LIMIT_POLICY } from "../../src/runtimes/signals.js";
import type { RuntimeAdapter, RuntimeRunOptions } from "../../src/runtimes/types.js";
import { SessionOutput } from "../../src/runtimes/types.js";

/** Adapter that runs a Node script as the "runtime". */
function scriptAdapter(script: string): RuntimeAdapter {
	return {
		id: "claude",
		executableName: "node",
		defaultModel: null,
		checkAvailable: () => true,
		buildCommand: () => ({
			executable: process.execPath,
			args: ["-e", script],
			stdinInput: "",
		}),
		parseStreamLine: () => null,
		buildFinalResult: (returncode, stdout, stderr, options: RuntimeRunOptions) => ({
			returncode,
			stdout,
			stderr,
			prompt: options.prompt,
			cwd: options.cwd ?? null,
			model: null,
			success: returncode === 0,
			sessionOutput: new SessionOutput(),
		}),
	};
}

const RESET_SECONDS = Math.floor(Date.now() / 1000) + 600;

/** Script that hits the usage limit on its first run, then succeeds. */
function limitThenSuccessScript(counterFile: string): string {
	return `
const fs = require("fs");
const f = ${JSON.stringify(counterFile)};
const n = fs.existsSync(f) ? Number(fs.readFileSync(f, "utf8")) : 0;
fs.writeFileSync(f, String(n + 1));
if (n === 0) {
  console.log(JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "rejected", resetsAt: ${RESET_SECONDS}, rateLimitType: "five_hour" } }));
  console.log(JSON.stringify({ type: "result", is_error: true, result: "You've hit your 5-hour limit" }));
  process.exit(1);
}
console.log(JSON.stringify({ type: "result", is_error: false, result: "done", usage: { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 3, cache_creation_input_tokens: 4 } }));
`;
}

describe("runRuntime", () => {
	let dir: string;
	const sleeps: number[] = [];

	beforeEach(() => {
		dir = mkdtempSync(path.join(tmpdir(), "af-runner-"));
		sleeps.length = 0;
		vi.spyOn(runnerTimers, "sleep").mockImplementation(async (ms: number) => {
			sleeps.push(ms);
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
		rmSync(dir, { recursive: true, force: true });
	});

	it("reports a completed call with token usage", async () => {
		const adapter = scriptAdapter(
			`console.log(JSON.stringify({ type: "result", result: "ok", usage: { input_tokens: 5, output_tokens: 6 } }))`,
		);
		const result = await runRuntime(adapter, { prompt: "" });
		expect(result.success).toBe(true);
		expect(result.endKind).toBe("completed");
		expect(result.usage?.outputTokens).toBe(6);
		expect(result.durationMs).toBeGreaterThanOrEqual(0);
	});

	it("reports an error with its exit code", async () => {
		const adapter = scriptAdapter(`process.stderr.write("boom"); process.exit(3)`);
		const result = await runRuntime(adapter, { prompt: "" });
		expect(result.success).toBe(false);
		expect(result.endKind).toBe("error");
		expect(result.returncode).toBe(3);
		expect(result.stderr).toBe("boom");
	});

	it("waits for a usage limit to reset, then runs the call again", async () => {
		const adapter = scriptAdapter(limitThenSuccessScript(path.join(dir, "count")));
		const notices: string[] = [];
		const result = await runRuntime(adapter, {
			prompt: "Do the task",
			onNotice: (_level, message) => notices.push(message),
		});
		expect(result.success).toBe(true);
		expect(result.endKind).toBe("completed");
		expect(sleeps).toHaveLength(1);
		// ~10 minutes to reset + 5 minute buffer
		expect(sleeps[0]).toBeGreaterThan(14 * 60_000);
		expect(sleeps[0]).toBeLessThanOrEqual(15 * 60_000);
		expect(notices[0]).toContain("Usage limit reached");
		// The call after the wait is told it resumes an interrupted run
		expect(result.prompt).toContain("Resumed after an interruption");
		expect(result.prompt).toContain("(usage limit)");
	});

	it("returns the usage limit without waiting when the reset is past the maximum wait", async () => {
		const adapter = scriptAdapter(limitThenSuccessScript(path.join(dir, "count")));
		const result = await runRuntime(adapter, {
			prompt: "",
			usageLimit: { ...DEFAULT_USAGE_LIMIT_POLICY, maxWaitMinutes: 5 },
		});
		expect(result.success).toBe(false);
		expect(result.endKind).toBe("usage-limit");
		expect(result.usageLimit?.limitType).toBe("five_hour");
		expect(sleeps).toHaveLength(0);
	});

	it("returns the usage limit without waiting when waiting is disabled", async () => {
		const adapter = scriptAdapter(limitThenSuccessScript(path.join(dir, "count")));
		const result = await runRuntime(adapter, { prompt: "", usageLimit: null });
		expect(result.endKind).toBe("usage-limit");
		expect(sleeps).toHaveLength(0);
	});

	it("kills the call at the step timeout", async () => {
		const adapter = scriptAdapter("setTimeout(() => {}, 60000)");
		const result = await runRuntime(adapter, { prompt: "", timeout: 0.3 });
		expect(result.success).toBe(false);
		expect(result.endKind).toBe("timeout");
	});

	it("kills the call at the workflow deadline when it comes first", async () => {
		const adapter = scriptAdapter("setTimeout(() => {}, 60000)");
		const result = await runRuntime(adapter, {
			prompt: "",
			timeout: 60,
			deadline: Date.now() + 300,
		});
		expect(result.endKind).toBe("workflow-timeout");
	});

	it("does not start the call when the workflow deadline has passed", async () => {
		const adapter = scriptAdapter("console.log('should not run')");
		const result = await runRuntime(adapter, { prompt: "", deadline: Date.now() - 1 });
		expect(result.endKind).toBe("workflow-timeout");
		expect(result.stdout).toBe("");
	});
});
