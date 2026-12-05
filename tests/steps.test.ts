/** Tests for step executors. */

import { mkdirSync, mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ConsoleOutput } from "../src/console.js";
import { WorkflowLogger } from "../src/logging/logger.js";
import { createProgress } from "../src/progress.js";
import { TemplateRenderer } from "../src/renderer.js";
import type { RuntimeAdapter } from "../src/runtimes/index.js";
import type { RuntimeResult, SessionOutput } from "../src/runtimes/index.js";
import {
	type BranchStepExecutor,
	type StepContext,
	StepExecutor,
	buildTemplateContext,
	resolveModel,
} from "../src/steps/base.js";
import { ConditionalStepExecutor } from "../src/steps/conditional-step.js";
import { ParallelStepExecutor } from "../src/steps/parallel-step.js";
import { SerialStepExecutor } from "../src/steps/serial-step.js";
import type { StepDefinition, WorkflowProgress, WorkflowSettings } from "../src/types.js";

// Mock runRuntime at module level
const mockRunRuntime = vi.fn();
vi.mock("../src/runtimes/process-runner.js", async (importOriginal) => {
	const original = await importOriginal<typeof import("../src/runtimes/process-runner.js")>();
	return {
		...original,
		runRuntime: (...args: unknown[]) => mockRunRuntime(...args),
	};
});

// Now import PromptStepExecutor and RalphLoopStepExecutor AFTER mock is set up
const { PromptStepExecutor } = await import("../src/steps/prompt-step.js");
const { RalphLoopStepExecutor } = await import("../src/steps/ralph-loop-step.js");

// --- Helpers ---

function createMockStream(): Writable {
	return new Writable({
		write(_chunk, _encoding, cb) {
			cb();
		},
	});
}

function makeStepDef(
	overrides: Partial<StepDefinition> & { name: string; type: StepDefinition["type"] },
): StepDefinition {
	return {
		steps: [],
		thenSteps: [],
		elseSteps: [],
		maxIterations: 5,
		pollingInterval: 30,
		onTimeout: "fail",
		onError: "fail",
		checkpoint: false,
		...overrides,
	};
}

function defaultSettings(): WorkflowSettings {
	return {
		maxRetry: 3,
		timeoutMinutes: 60,
		trackProgress: true,
		autofix: "off",
		terminalOutput: "base",
		bypassPermissions: false,
		strictMode: false,
		model: null,
		requiredTools: [],
		worktree: {
			enabled: false,
			location: "sibling",
			directory: null,
			cleanup: "on-success",
		},
	};
}

// --- Fixtures ---

let tempDir: string;
let mockLogger: WorkflowLogger;

beforeEach(() => {
	vi.clearAllMocks();
	tempDir = mkdtempSync(path.join(os.tmpdir(), "steps-test-"));
	const logDir = path.join(tempDir, "agentic", "outputs", "test-workflow-id");
	mkdirSync(logDir, { recursive: true });
	mockLogger = new WorkflowLogger("test-workflow-id", tempDir);
});

function createMockAdapter(): RuntimeAdapter {
	return {
		id: "claude",
		executableName: "claude",
		defaultModel: "sonnet",
		checkAvailable: () => true,
		buildCommand: () => ({
			executable: "claude",
			args: [],
			stdinInput: "",
		}),
		parseStreamLine: () => null,
		buildFinalResult: (returncode, stdout, stderr, options): RuntimeResult => ({
			returncode,
			stdout,
			stderr,
			prompt: options.prompt,
			cwd: options.cwd ?? null,
			model: options.model ?? null,
			success: returncode === 0,
			sessionOutput: { sessionId: null, isSuccess: false, context: "" },
		}),
	};
}

function createStepContext(overrides?: Partial<StepContext>): StepContext {
	return {
		repoRoot: tempDir,
		config: {
			claude: { model: "sonnet" },
			defaults: {
				maxRetry: 3,
				timeoutMinutes: 60,
			},
		},
		renderer: new TemplateRenderer(),
		runtimeAdapter: createMockAdapter(),
		workflowSettings: defaultSettings(),
		workflowId: "test-workflow-id",
		outputDir: tempDir,
		variables: { test_var: "test_value" },
		outputs: {},
		...overrides,
	};
}

function createWorkflowProgress(): WorkflowProgress {
	return createProgress("test-workflow-id", "test-workflow", ["step1", "step2"], {});
}

// --- Tests ---

describe("StepContext", () => {
	it("should build template context with workflow_id", () => {
		const context = createStepContext({
			workflowId: "test-workflow-456",
			variables: { task: "feature" },
			outputs: { plan: { summary: "test" } },
		});

		const templateCtx = buildTemplateContext(context);

		expect(templateCtx.workflow_id).toBe("test-workflow-456");
		expect((templateCtx.variables as Record<string, unknown>).task).toBe("feature");
		expect(
			((templateCtx.outputs as Record<string, unknown>).plan as Record<string, unknown>).summary,
		).toBe("test");
		// Variables should also be spread at top level
		expect(templateCtx.task).toBe("feature");
	});
});

describe("resolveModel", () => {
	it("should prioritize step model", () => {
		const context = createStepContext({
			workflowSettings: { ...defaultSettings(), model: "haiku" },
		});
		expect(resolveModel(context, "opus")).toBe("opus");
	});

	it("should use workflow model when step has none", () => {
		const context = createStepContext({
			workflowSettings: { ...defaultSettings(), model: "haiku" },
		});
		expect(resolveModel(context, null)).toBe("haiku");
	});

	it("should fall back to config default", () => {
		const context = createStepContext({
			config: { defaults: { model: "opus" } },
			workflowSettings: defaultSettings(),
		});
		expect(resolveModel(context, null)).toBe("opus");
	});

	it("should fall back to adapter default when nothing is configured", () => {
		const context = createStepContext({
			config: { defaults: {} },
			workflowSettings: defaultSettings(),
		});
		expect(resolveModel(context, null)).toBe("sonnet");
	});

	it("should resolve per-runtime model from config", () => {
		const codexAdapter = { ...createMockAdapter(), id: "codex" as const, defaultModel: "gpt-5.5" };
		const context = createStepContext({
			config: { codex: { model: "gpt-5.5" } },
			runtimeAdapter: codexAdapter,
			workflowSettings: defaultSettings(),
		});
		expect(resolveModel(context, null)).toBe("gpt-5.5");
	});

	it("should fall back to defaults.model for backward compatibility", () => {
		const context = createStepContext({
			config: { defaults: { model: "opus" } },
			workflowSettings: defaultSettings(),
		});
		expect(resolveModel(context, null)).toBe("opus");
	});

	it("should return null when the adapter has no default model", () => {
		const codexAdapter = { ...createMockAdapter(), id: "codex" as const, defaultModel: null };
		const context = createStepContext({
			config: { defaults: {} },
			runtimeAdapter: codexAdapter,
			workflowSettings: defaultSettings(),
		});
		expect(resolveModel(context, null)).toBeNull();
	});

	it("should not apply settings.model to a step that overrode the runtime", () => {
		const codexAdapter = { ...createMockAdapter(), id: "codex" as const, defaultModel: null };
		const context = createStepContext({
			config: { claude: { model: "sonnet" } },
			runtimeAdapter: codexAdapter,
			workflowRuntimeId: "claude",
			workflowSettings: { ...defaultSettings(), model: "haiku" },
		});
		// "haiku" belongs to the claude namespace and would be rejected by codex.
		expect(resolveModel(context, null)).toBeNull();
	});

	it("should apply settings.model when the step runtime matches the workflow runtime", () => {
		const context = createStepContext({
			workflowRuntimeId: "claude",
			workflowSettings: { ...defaultSettings(), model: "haiku" },
		});
		expect(resolveModel(context, null)).toBe("haiku");
	});
});

describe("StepExecutor base", () => {
	it("should be an abstract class that subclasses extend", () => {
		// Verify that PromptStepExecutor extends StepExecutor
		const executor = new PromptStepExecutor();
		expect(executor).toBeInstanceOf(StepExecutor);
	});
});

describe("PromptStepExecutor", () => {
	it("should be instantiable", () => {
		const executor = new PromptStepExecutor();
		expect(executor).toBeDefined();
	});

	it("should execute a basic prompt", async () => {
		mockRunRuntime.mockResolvedValue({
			success: true,
			stdout: "Output",
			stderr: "",
			sessionOutput: {
				isSuccess: true,
				context: "Done",
				sessionId: "test-session",
			},
		});

		const step = makeStepDef({
			name: "test-prompt",
			type: "prompt",
			prompt: "Test prompt content",
		});

		const context = createStepContext();
		const progress = createWorkflowProgress();
		const consoleOut = new ConsoleOutput(createMockStream());

		const executor = new PromptStepExecutor();
		await executor.execute(step, progress, context, mockLogger, consoleOut);

		expect(mockRunRuntime).toHaveBeenCalledOnce();
		const callArgs = mockRunRuntime.mock.calls[0][1];
		expect(callArgs.prompt).toContain("Test prompt content");
	});

	it("should execute a prompt with variable interpolation", async () => {
		mockRunRuntime.mockResolvedValue({
			success: true,
			stdout: "Output",
			stderr: "",
			sessionOutput: {
				isSuccess: true,
				context: "Done",
				sessionId: null,
			},
		});

		const step = makeStepDef({
			name: "test-prompt",
			type: "prompt",
			prompt: "Value is {{ variables.test_var }}",
		});

		const context = createStepContext();
		const progress = createWorkflowProgress();
		const consoleOut = new ConsoleOutput(createMockStream());

		const executor = new PromptStepExecutor();
		await executor.execute(step, progress, context, mockLogger, consoleOut);

		const callArgs = mockRunRuntime.mock.calls[0][1];
		expect(callArgs.prompt).toContain("test_value");
	});

	it("should let step-level bypass-permissions override workflow settings", async () => {
		mockRunRuntime.mockResolvedValue({
			success: true,
			stdout: "Output",
			stderr: "",
			sessionOutput: {
				isSuccess: true,
				context: "Done",
				sessionId: null,
			},
		});

		const step = makeStepDef({
			name: "test-prompt",
			type: "prompt",
			prompt: "Test prompt content",
			bypassPermissions: true,
		});

		const context = createStepContext({
			workflowSettings: { ...defaultSettings(), bypassPermissions: false },
		});
		const progress = createWorkflowProgress();
		const consoleOut = new ConsoleOutput(createMockStream());

		const executor = new PromptStepExecutor();
		await executor.execute(step, progress, context, mockLogger, consoleOut);

		const callArgs = mockRunRuntime.mock.calls[0][1];
		expect(callArgs.skipPermissions).toBe(true);
	});
});

describe("ConditionalStepExecutor", () => {
	it("should be instantiable", () => {
		const branchExecutor: BranchStepExecutor = vi.fn();
		const executor = new ConditionalStepExecutor(branchExecutor);
		expect(executor).toBeDefined();
	});

	it("should evaluate true condition", () => {
		const branchExecutor: BranchStepExecutor = vi.fn();
		const executor = new ConditionalStepExecutor(branchExecutor);
		const context = { variables: { enabled: true } };
		expect(executor.evaluateCondition("variables.enabled", context)).toBe(true);
	});

	it("should evaluate false condition", () => {
		const branchExecutor: BranchStepExecutor = vi.fn();
		const executor = new ConditionalStepExecutor(branchExecutor);
		const context = { variables: { enabled: false } };
		expect(executor.evaluateCondition("variables.enabled", context)).toBe(false);
	});

	it("should evaluate string comparison", () => {
		const branchExecutor: BranchStepExecutor = vi.fn();
		const executor = new ConditionalStepExecutor(branchExecutor);
		const context = { variables: { status: "active" } };
		expect(executor.evaluateCondition("variables.status == 'active'", context)).toBe(true);
	});

	it("should evaluate inequality comparison", () => {
		const branchExecutor: BranchStepExecutor = vi.fn();
		const executor = new ConditionalStepExecutor(branchExecutor);
		const context = { variables: { status: "active" } };
		expect(executor.evaluateCondition("variables.status != 'inactive'", context)).toBe(true);
	});

	it("should evaluate literal true/false", () => {
		const branchExecutor: BranchStepExecutor = vi.fn();
		const executor = new ConditionalStepExecutor(branchExecutor);
		expect(executor.evaluateCondition("true", {})).toBe(true);
		expect(executor.evaluateCondition("false", {})).toBe(false);
		expect(executor.evaluateCondition("1", {})).toBe(true);
		expect(executor.evaluateCondition("0", {})).toBe(false);
	});
});

describe("SerialStepExecutor", () => {
	it("should be instantiable", () => {
		const branchExecutor: BranchStepExecutor = vi.fn();
		const executor = new SerialStepExecutor(branchExecutor);
		expect(executor).toBeDefined();
	});

	it("should execute serial steps in order", async () => {
		const branchExecutor = vi.fn<BranchStepExecutor>().mockResolvedValue({
			success: true,
			outputSummary: "Done",
		});

		const executor = new SerialStepExecutor(branchExecutor);
		const innerSteps = [
			makeStepDef({ name: "inner1", type: "prompt", prompt: "Step 1" }),
			makeStepDef({ name: "inner2", type: "prompt", prompt: "Step 2" }),
		];

		const step = makeStepDef({
			name: "serial-step",
			type: "serial",
			steps: innerSteps,
		});

		const context = createStepContext();
		const progress = createWorkflowProgress();
		const consoleOut = new ConsoleOutput(createMockStream());

		await executor.execute(step, progress, context, mockLogger, consoleOut);

		expect(branchExecutor).toHaveBeenCalledTimes(2);
	});

	it("should stop on first failure", async () => {
		const branchExecutor = vi
			.fn<BranchStepExecutor>()
			.mockResolvedValueOnce({ success: true, outputSummary: "Done" })
			.mockResolvedValueOnce({ success: false, error: "Failed" });

		const executor = new SerialStepExecutor(branchExecutor);
		const innerSteps = [
			makeStepDef({ name: "inner1", type: "prompt", prompt: "Step 1" }),
			makeStepDef({ name: "inner2", type: "prompt", prompt: "Step 2" }),
			makeStepDef({ name: "inner3", type: "prompt", prompt: "Step 3" }),
		];

		const step = makeStepDef({
			name: "serial-step",
			type: "serial",
			steps: innerSteps,
		});

		const context = createStepContext();
		const progress = createWorkflowProgress();
		const consoleOut = new ConsoleOutput(createMockStream());

		const result = await executor.execute(step, progress, context, mockLogger, consoleOut);

		expect(result.success).toBe(false);
		expect(branchExecutor).toHaveBeenCalledTimes(2);
	});

	it("should handle empty steps", async () => {
		const branchExecutor: BranchStepExecutor = vi.fn();
		const executor = new SerialStepExecutor(branchExecutor);

		const step = makeStepDef({
			name: "serial-step",
			type: "serial",
			steps: [],
		});

		const context = createStepContext();
		const progress = createWorkflowProgress();
		const consoleOut = new ConsoleOutput(createMockStream());

		const result = await executor.execute(step, progress, context, mockLogger, consoleOut);

		expect(result.success).toBe(true);
		expect(result.outputSummary).toContain("No sub-steps");
	});
});

describe("StepExecutor retry", () => {
	it("should retry on failure then succeed", async () => {
		mockRunRuntime
			.mockResolvedValueOnce({
				success: false,
				returncode: 1,
				stdout: "",
				stderr: "Error",
				sessionOutput: { isSuccess: false, context: "Failed" },
			})
			.mockResolvedValueOnce({
				success: true,
				stdout: "Output",
				stderr: "",
				sessionOutput: { isSuccess: true, context: "Done", sessionId: null },
			});

		const step = makeStepDef({
			name: "test-prompt",
			type: "prompt",
			prompt: "Test",
			stepMaxRetry: 2,
		});

		const context = createStepContext();
		const progress = createWorkflowProgress();
		const consoleOut = new ConsoleOutput(createMockStream());

		const executor = new PromptStepExecutor();
		await executor.execute(step, progress, context, mockLogger, consoleOut);

		expect(mockRunRuntime).toHaveBeenCalledTimes(2);
	});
});

describe("ParallelStepExecutor", () => {
	it("should execute all branches exactly once with queue-based concurrency", async () => {
		const executedBranches: string[] = [];
		const branchExecutor = vi.fn<BranchStepExecutor>(async (step) => {
			executedBranches.push(step.name);
			return { success: true, outputSummary: `Done ${step.name}` };
		});

		const executor = new ParallelStepExecutor(branchExecutor);
		const innerSteps = [
			makeStepDef({ name: "branch-a", type: "prompt", prompt: "A" }),
			makeStepDef({ name: "branch-b", type: "prompt", prompt: "B" }),
			makeStepDef({ name: "branch-c", type: "prompt", prompt: "C" }),
			makeStepDef({ name: "branch-d", type: "prompt", prompt: "D" }),
			makeStepDef({ name: "branch-e", type: "prompt", prompt: "E" }),
		];

		const step = makeStepDef({
			name: "parallel-step",
			type: "parallel",
			steps: innerSteps,
		});

		const context = createStepContext({
			config: { defaults: {}, execution: { maxWorkers: 2 } },
		});
		const progress = createProgress("test-wf", "test-workflow", ["parallel-step"], {});
		const consoleOut = new ConsoleOutput(createMockStream());

		const result = await executor.execute(step, progress, context, mockLogger, consoleOut);

		expect(result.success).toBe(true);
		// Every branch must execute exactly once
		expect(executedBranches.sort()).toEqual([
			"branch-a",
			"branch-b",
			"branch-c",
			"branch-d",
			"branch-e",
		]);
		expect(branchExecutor).toHaveBeenCalledTimes(5);
	});

	it("should call updateStepCompleted when all branches succeed", async () => {
		const branchExecutor = vi.fn<BranchStepExecutor>(async () => {
			return { success: true, outputSummary: "Done" };
		});

		const executor = new ParallelStepExecutor(branchExecutor);
		const innerSteps = [makeStepDef({ name: "branch-a", type: "prompt", prompt: "A" })];

		const step = makeStepDef({
			name: "parallel-step",
			type: "parallel",
			steps: innerSteps,
		});

		const context = createStepContext();
		const progress = createProgress("test-wf", "test-workflow", ["parallel-step"], {});
		const consoleOut = new ConsoleOutput(createMockStream());

		const result = await executor.execute(step, progress, context, mockLogger, consoleOut);

		expect(result.success).toBe(true);
		// currentStep should be cleared by updateStepCompleted
		expect(progress.currentStep).toBeNull();
		// Step should appear in completedSteps
		expect(progress.completedSteps.some((s) => s.name === "parallel-step")).toBe(true);
	});

	it("should handle empty steps", async () => {
		const branchExecutor: BranchStepExecutor = vi.fn();
		const executor = new ParallelStepExecutor(branchExecutor);

		const step = makeStepDef({
			name: "parallel-step",
			type: "parallel",
			steps: [],
		});

		const context = createStepContext();
		const progress = createProgress("test-wf", "test-workflow", ["parallel-step"], {});
		const consoleOut = new ConsoleOutput(createMockStream());

		const result = await executor.execute(step, progress, context, mockLogger, consoleOut);

		expect(result.success).toBe(true);
		expect(result.outputSummary).toContain("No sub-steps");
	});

	it("should track failed branches", async () => {
		const branchExecutor = vi.fn<BranchStepExecutor>(async (step) => {
			if (step.name === "branch-b") {
				return { success: false, error: "Branch B failed" };
			}
			return { success: true, outputSummary: "Done" };
		});

		const executor = new ParallelStepExecutor(branchExecutor);
		const innerSteps = [
			makeStepDef({ name: "branch-a", type: "prompt", prompt: "A" }),
			makeStepDef({ name: "branch-b", type: "prompt", prompt: "B" }),
		];

		const step = makeStepDef({
			name: "parallel-step",
			type: "parallel",
			steps: innerSteps,
		});

		const context = createStepContext();
		const progress = createProgress("test-wf", "test-workflow", ["parallel-step"], {});
		const consoleOut = new ConsoleOutput(createMockStream());

		const result = await executor.execute(step, progress, context, mockLogger, consoleOut);

		expect(result.success).toBe(false);
		expect(result.error).toContain("branch-b");
	});
});

describe("RalphLoopStepExecutor cwdOverride", () => {
	it("should use cwdOverride when set", async () => {
		mockRunRuntime.mockResolvedValue({
			success: true,
			stdout: '{"ralph_complete": true, "promise": "DONE"}',
			stderr: "",
			sessionOutput: { isSuccess: true, context: "Done", sessionId: null },
		});

		const step = makeStepDef({
			name: "fix-loop",
			type: "ralph-loop",
			prompt: "Fix all bugs",
			maxIterations: 3,
			completionPromise: "DONE",
		});

		const worktreePath = "/tmp/wt-override";
		const context = createStepContext({ cwdOverride: worktreePath });
		const progress = createWorkflowProgress();
		const consoleOut = new ConsoleOutput(createMockStream());

		const executor = new RalphLoopStepExecutor();
		await executor.execute(step, progress, context, mockLogger, consoleOut);

		expect(mockRunRuntime).toHaveBeenCalled();
		const callArgs = mockRunRuntime.mock.calls[0][1];
		// cwdOverride should be used as cwd instead of repoRoot
		expect(callArgs.cwd).toBe(worktreePath);
	});

	it("should fall back to repoRoot when cwdOverride is not set", async () => {
		mockRunRuntime.mockResolvedValue({
			success: true,
			stdout: '{"ralph_complete": true, "promise": "DONE"}',
			stderr: "",
			sessionOutput: { isSuccess: true, context: "Done", sessionId: null },
		});

		const step = makeStepDef({
			name: "fix-loop",
			type: "ralph-loop",
			prompt: "Fix all bugs",
			maxIterations: 3,
			completionPromise: "DONE",
		});

		const context = createStepContext({ cwdOverride: null });
		const progress = createWorkflowProgress();
		const consoleOut = new ConsoleOutput(createMockStream());

		const executor = new RalphLoopStepExecutor();
		await executor.execute(step, progress, context, mockLogger, consoleOut);

		expect(mockRunRuntime).toHaveBeenCalled();
		const callArgs = mockRunRuntime.mock.calls[0][1];
		// No cwdOverride: should fall back to repoRoot
		expect(callArgs.cwd).toBe(tempDir);
	});
});

describe("Step timeouts and end reasons", () => {
	function ralphStep(overrides: Partial<StepDefinition> = {}): StepDefinition {
		return makeStepDef({
			name: "loop",
			type: "ralph-loop",
			prompt: "Do the next unit",
			maxIterations: 5,
			completionPromise: "DONE",
			...overrides,
		});
	}

	function failed(endKind: string, extra: Partial<RuntimeResult> = {}): Partial<RuntimeResult> {
		return {
			success: false,
			returncode: 1,
			stdout: "",
			stderr: "",
			sessionOutput: { isSuccess: false, context: "", sessionId: null } as SessionOutput,
			endKind: endKind as RuntimeResult["endKind"],
			durationMs: 10 * 60_000,
			...extra,
		};
	}

	const done = {
		success: true,
		returncode: 0,
		stdout: '{"ralph_complete": true, "promise": "DONE"}',
		stderr: "",
		sessionOutput: { isSuccess: true, context: "Done", sessionId: null },
		endKind: "completed",
		durationMs: 60_000,
		usage: {
			inputTokens: 1,
			outputTokens: 2000,
			cacheReadTokens: 3000,
			cacheCreationTokens: 4,
			peakContextTokens: 120_000,
			costUsd: null,
			turns: 3,
		},
	};

	async function runRalph(step: StepDefinition, context = createStepContext()) {
		const progress = createWorkflowProgress();
		const consoleOut = new ConsoleOutput(createMockStream());
		const result = await new RalphLoopStepExecutor().execute(
			step,
			progress,
			context,
			mockLogger,
			consoleOut,
		);
		return { result, progress };
	}

	it("passes no step timeout when timeout-minutes is not set", async () => {
		mockRunRuntime.mockResolvedValue(done);
		await runRalph(ralphStep());
		const options = mockRunRuntime.mock.calls[0][1];
		expect(options.timeout).toBeNull();
		expect(options.deadline).toBeNull();
		expect(options.usageLimit.wait).toBe(true);
	});

	it("passes the step timeout and workflow deadline when set", async () => {
		mockRunRuntime.mockResolvedValue(done);
		const deadline = Date.now() + 3_600_000;
		await runRalph(ralphStep({ stepTimeoutMinutes: 240 }), createStepContext({ deadline }));
		const options = mockRunRuntime.mock.calls[0][1];
		expect(options.timeout).toBe(240 * 60);
		expect(options.deadline).toBe(deadline);
	});

	it("continues after an iteration timeout and records each iteration", async () => {
		mockRunRuntime
			.mockResolvedValueOnce(failed("timeout", { timeoutMinutes: 30 }))
			.mockResolvedValueOnce(done);
		const { result } = await runRalph(ralphStep());
		expect(result.success).toBe(true);
		expect(mockRunRuntime).toHaveBeenCalledTimes(2);

		const { readRalphIterationRecords } = await import("../src/ralph-loop.js");
		const records = readRalphIterationRecords("loop", tempDir);
		expect(records.map((r) => r.endKind)).toEqual(["timeout", "completed"]);
		expect(records[0].reason).toBe("timed out after 30 min (step timeout-minutes)");
		expect(records[1].usage?.peakContextTokens).toBe(120_000);
		expect(Date.parse(records[1].endedAt ?? "")).toBeGreaterThanOrEqual(
			Date.parse(records[1].startedAt),
		);
	});

	it("stops at a usage limit without using up iterations, keeping the loop resumable", async () => {
		mockRunRuntime.mockResolvedValue(
			failed("usage-limit", {
				durationMs: 2000,
				usageLimit: {
					resetsAt: Date.UTC(2026, 11, 7),
					limitType: "seven_day",
					message: "You've hit your weekly limit",
				},
			}),
		);
		const { result, progress } = await runRalph(ralphStep());
		expect(result.success).toBe(false);
		expect(result.error).toContain("usage limit reached");
		expect(mockRunRuntime).toHaveBeenCalledTimes(1);
		expect(progress.status).toBe("failed");

		const { loadRalphState } = await import("../src/ralph-loop.js");
		const state = loadRalphState("test-workflow-id", "loop", tempDir);
		expect(state?.active).toBe(true);
		expect(state?.iteration).toBe(1);
	});

	it("tells the resumed iteration it was cut off by the usage limit", async () => {
		mockRunRuntime.mockResolvedValueOnce(
			failed("usage-limit", {
				durationMs: 2000,
				usageLimit: { resetsAt: null, limitType: "seven_day", message: "weekly limit" },
			}),
		);
		await runRalph(ralphStep());
		mockRunRuntime.mockResolvedValueOnce(done);
		const { result } = await runRalph(ralphStep());
		expect(result.success).toBe(true);
		const resumedPrompt = mockRunRuntime.mock.calls[1][1].prompt as string;
		expect(resumedPrompt.startsWith("## Resumed after an interruption")).toBe(true);
		expect(resumedPrompt).toContain("usage limit reached");
		expect(resumedPrompt).toContain("Iteration 1/5");
	});

	it("fails the loop when the completion reports isSuccess false", async () => {
		mockRunRuntime.mockResolvedValue({
			...done,
			stdout:
				'{"isSuccess": false, "context": "blocked on a halt", "ralph_complete": true, "promise": "DONE"}',
		});
		const { result, progress } = await runRalph(ralphStep());
		expect(result.success).toBe(false);
		expect(result.error).toBe("Ralph loop failed: blocked on a halt");
		expect(progress.status).toBe("failed");
	});

	it("stops after two quick failures in a row", async () => {
		mockRunRuntime.mockResolvedValue(
			failed("error", { durationMs: 3000, stderr: "API Error: 500" }),
		);
		const { result } = await runRalph(ralphStep({ maxIterations: 10 }));
		expect(result.success).toBe(false);
		expect(mockRunRuntime).toHaveBeenCalledTimes(2);
		expect(result.error).toContain("2 iterations in a row failed in under a minute");
		expect(result.error).toContain("exited with code 1: API Error: 500");
	});

	it("does not count slow failures as quick failures", async () => {
		mockRunRuntime
			.mockResolvedValueOnce(failed("error", { durationMs: 3000 }))
			.mockResolvedValueOnce(failed("error", { durationMs: 5 * 60_000 }))
			.mockResolvedValueOnce(failed("error", { durationMs: 3000 }))
			.mockResolvedValueOnce(done);
		const { result } = await runRalph(ralphStep());
		expect(result.success).toBe(true);
		expect(mockRunRuntime).toHaveBeenCalledTimes(4);
	});

	it("stops before an iteration when the workflow deadline has passed", async () => {
		const { result } = await runRalph(ralphStep(), createStepContext({ deadline: Date.now() - 1 }));
		expect(result.success).toBe(false);
		expect(result.error).toContain("workflow timeout reached");
		expect(mockRunRuntime).not.toHaveBeenCalled();
	});

	it("prompt step does not retry after a usage limit", async () => {
		mockRunRuntime.mockResolvedValue(
			failed("usage-limit", {
				usageLimit: { resetsAt: null, limitType: null, message: "You've hit your limit" },
			}),
		);
		const step = makeStepDef({ name: "p", type: "prompt", prompt: "hi", stepMaxRetry: 3 });
		const progress = createWorkflowProgress();
		const result = await new PromptStepExecutor().execute(
			step,
			progress,
			createStepContext(),
			mockLogger,
			new ConsoleOutput(createMockStream()),
		);
		expect(result.success).toBe(false);
		expect(mockRunRuntime).toHaveBeenCalledTimes(1);
		expect(result.error).toContain(
			"usage limit reached (You've hit your limit; resets at unknown)",
		);
	});

	it("prompt step reports the timeout reason", async () => {
		mockRunRuntime.mockResolvedValue(failed("timeout", { timeoutMinutes: 15 }));
		const step = makeStepDef({
			name: "p",
			type: "prompt",
			prompt: "hi",
			stepMaxRetry: 0,
			stepTimeoutMinutes: 15,
		});
		const result = await new PromptStepExecutor().execute(
			step,
			createWorkflowProgress(),
			createStepContext(),
			mockLogger,
			new ConsoleOutput(createMockStream()),
		);
		expect(result.error).toBe("timed out after 15 min (step timeout-minutes)");
		expect(mockRunRuntime.mock.calls[0][1].timeout).toBe(15 * 60);
	});
});

describe("ParallelStepExecutor warn policy and the workflow timeout", () => {
	async function runWarnParallel(deadline: number | null) {
		const branchExecutor = vi.fn<BranchStepExecutor>(async (_step, progress) => {
			progress.status = "failed";
			return { success: false, error: "stopped by the workflow timeout" };
		});
		const executor = new ParallelStepExecutor(branchExecutor);
		const step = makeStepDef({
			name: "parallel-step",
			type: "parallel",
			onFailure: "warn",
			steps: [makeStepDef({ name: "branch-a", type: "prompt", prompt: "A" })],
		});
		const progress = createProgress("test-wf", "test-workflow", ["parallel-step"], {});
		progress.status = "running";
		const result = await executor.execute(
			step,
			progress,
			createStepContext({ deadline }),
			mockLogger,
			new ConsoleOutput(createMockStream()),
		);
		return { result, progress };
	}

	it("treats branch failures as warnings before the deadline", async () => {
		const { result, progress } = await runWarnParallel(Date.now() + 3_600_000);
		expect(result.success).toBe(true);
		expect(progress.status).toBe("running");
	});

	it("fails the workflow once the deadline has passed", async () => {
		const { result, progress } = await runWarnParallel(Date.now() - 1);
		expect(result.success).toBe(false);
		expect(progress.status).toBe("failed");
	});
});
