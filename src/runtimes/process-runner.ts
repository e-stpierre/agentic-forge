/** Shared process runner for all runtime adapters. */

import { type ChildProcess, execFile, spawn } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";

import type { ConsoleOutput } from "../console.js";
import {
	DEFAULT_USAGE_LIMIT_POLICY,
	UsageLimitTracker,
	UsageTracker,
	buildInterruptionNote,
	detectUsageLimitInText,
	planUsageLimitWait,
} from "./signals.js";
import type {
	RuntimeAdapter,
	RuntimeEndKind,
	RuntimeResult,
	RuntimeRunOptions,
	StreamEvent,
} from "./types.js";
import { resolveCmdScript } from "./utils.js";

/** Stop retrying after this many usage limit waits in a row within one call. */
const MAX_CONSECUTIVE_LIMIT_WAITS = 3;

/** Grace period before a POSIX process that ignored SIGTERM gets SIGKILL. */
const KILL_GRACE_MS = 5000;

/** Write a debug entry to spawn-debug.log in the output directory when AF_DEBUG_SPAWN is set. */
function spawnDebug(outputDir: string | null | undefined, label: string, data: unknown): void {
	if (!process.env.AF_DEBUG_SPAWN || !outputDir) return;
	try {
		mkdirSync(outputDir, { recursive: true });
		const logPath = path.join(outputDir, "spawn-debug.log");
		const ts = new Date().toISOString();
		const line = `[${ts}] ${label}: ${typeof data === "string" ? data : JSON.stringify(data)}\n`;
		appendFileSync(logPath, line);
	} catch {
		// Debug logging must never break the workflow
	}
}

/** Sleep that resolves after `ms` milliseconds. Exported for tests. */
export const runnerTimers = {
	sleep: (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms)),
	now: (): number => Date.now(),
};

/**
 * Run a workflow step using the specified runtime adapter.
 *
 * When the runtime reports a usage limit, waits until the limit resets (plus a
 * buffer) and runs the call again, as allowed by `options.usageLimit`. A wait
 * longer than the policy's maximum, or past the workflow deadline, returns the
 * result with `endKind: "usage-limit"` so the caller can stop the workflow.
 * The call that runs after a wait gets an interruption note before its prompt.
 */
export async function runRuntime(
	adapter: RuntimeAdapter,
	options: RuntimeRunOptions,
): Promise<RuntimeResult> {
	const policy = options.usageLimit === undefined ? DEFAULT_USAGE_LIMIT_POLICY : options.usageLimit;
	let waits = 0;
	let callOptions = options;

	for (;;) {
		const result = await runRuntimeOnce(adapter, callOptions);
		if (result.endKind !== "usage-limit" || !result.usageLimit) {
			return result;
		}

		const limit = result.usageLimit;
		const resetText = limit.resetsAt ? new Date(limit.resetsAt).toISOString() : "unknown";
		if (!policy) {
			options.onNotice?.(
				"warning",
				`Usage limit reached (resets at ${resetText}); waiting is disabled`,
			);
			return result;
		}
		const plan = planUsageLimitWait(limit, policy, runnerTimers.now(), options.deadline ?? null);
		if (!plan.wait || waits >= MAX_CONSECUTIVE_LIMIT_WAITS) {
			const reason = plan.reason ?? `${waits} usage limit waits in a row did not clear the limit`;
			options.onNotice?.(
				"warning",
				`Usage limit reached (resets at ${resetText}); not waiting: ${reason}`,
			);
			return result;
		}

		waits++;
		const resumeAt = new Date(plan.resumeAt);
		const minutes = Math.ceil(plan.waitMs / 60_000);
		const message = `Usage limit reached: ${limit.message.split("\n")[0]}. Waiting ${minutes} min, resuming at ${resumeAt.toLocaleString()} (${resumeAt.toISOString()})`;
		options.onNotice?.("warning", message);
		options.console?.info(message);
		const stoppedAt = new Date(runnerTimers.now());
		await runnerTimers.sleep(plan.waitMs);
		const note = buildInterruptionNote("usage limit", stoppedAt, new Date(runnerTimers.now()));
		callOptions = { ...options, prompt: note + options.prompt };
		options.onNotice?.("info", "Usage limit wait over, running the call again");
		options.console?.info("Usage limit wait over, running the call again");
	}
}

/** Kill a process and its children: taskkill /T on Windows, SIGTERM then SIGKILL elsewhere. */
export function killProcessTree(proc: ChildProcess): void {
	if (proc.pid === undefined || proc.exitCode !== null) return;
	if (process.platform === "win32") {
		execFile("taskkill", ["/pid", String(proc.pid), "/T", "/F"], (err) => {
			if (err) proc.kill();
		});
		return;
	}
	proc.kill("SIGTERM");
	const timer = setTimeout(() => {
		if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
	}, KILL_GRACE_MS);
	timer.unref();
}

/**
 * Run one runtime call.
 *
 * Handles:
 * - Command building via adapter
 * - Process spawning with stdin/stdout/stderr
 * - Stream parsing via adapter
 * - Console output (streaming or silent)
 * - Step and workflow timeouts, with the process tree killed on expiry
 * - Usage limit and token usage tracking from the stream
 * - Result assembly via adapter, with the end reason attached
 */
async function runRuntimeOnce(
	adapter: RuntimeAdapter,
	options: RuntimeRunOptions,
): Promise<RuntimeResult> {
	const startedAt = runnerTimers.now();

	// Effective timeout: the shorter of the step timeout and the time left
	// before the workflow deadline.
	const stepTimeoutMs = options.timeout ? options.timeout * 1000 : null;
	const deadlineMs = options.deadline ? options.deadline - startedAt : null;
	let timeoutMs: number | null = stepTimeoutMs;
	let timeoutKind: RuntimeEndKind = "timeout";
	if (deadlineMs !== null && (timeoutMs === null || deadlineMs < timeoutMs)) {
		timeoutMs = deadlineMs;
		timeoutKind = "workflow-timeout";
	}

	if (timeoutMs !== null && timeoutMs <= 0) {
		// Deadline already passed: do not start the process
		const result = adapter.buildFinalResult(
			1,
			"",
			"Workflow timeout reached before the call started",
			options,
		);
		return {
			...result,
			success: false,
			endKind: "workflow-timeout",
			durationMs: 0,
			timeoutMinutes: null,
		};
	}

	return new Promise((resolve) => {
		const command = adapter.buildCommand(options);
		const { executable, args, env: extraEnv, stdinInput } = command;

		// Merge extra env vars with process.env
		const env = extraEnv ? { ...process.env, ...extraEnv } : process.env;

		// On Windows, .cmd wrappers from npm cannot be spawned directly by
		// Node's spawn(). Resolve the underlying .js entry point and run it
		// with node, which avoids shell quoting issues with multi-line prompts.
		let spawnExe = executable;
		let spawnArgs = args;
		if (process.platform === "win32" && /\.(cmd|bat)$/i.test(executable)) {
			const script = resolveCmdScript(executable);
			if (script) {
				spawnExe = process.execPath;
				spawnArgs = [script, ...args];
			}
		}

		// When there is no stdin input, use "ignore" so the child process
		// does not see an open pipe and try to read from it (e.g. Codex).
		const useStdin = stdinInput && stdinInput.length > 0;

		spawnDebug(options.outputDir, "SPAWN", {
			exe: spawnExe,
			args: spawnArgs.map((a, i) => (a.length > 100 ? `[${i}](${a.length}ch)` : `[${i}]${a}`)),
			stdin: useStdin ? "pipe" : "ignore",
			cwd: options.cwd,
			adapterId: adapter.id,
			originalExe: executable,
		});

		const proc = spawn(spawnExe, spawnArgs, {
			cwd: options.cwd ?? undefined,
			env,
			stdio: [useStdin ? "pipe" : "ignore", "pipe", "pipe"],
		});

		// Handle spawn errors (e.g., executable not found at runtime)
		proc.on("error", (err) => {
			spawnDebug(options.outputDir, "SPAWN_ERROR", err.message);
			const result = adapter.buildFinalResult(-1, "", err.message, options);
			resolve({
				...result,
				success: false,
				endKind: "spawn-error",
				durationMs: runnerTimers.now() - startedAt,
			});
		});

		// Write prompt to stdin
		if (useStdin && proc.stdin) {
			proc.stdin.write(stdinInput);
			proc.stdin.end();
		}

		// Show user prompt at start in streaming mode
		if (options.printOutput && options.console) {
			options.console.streamText(stdinInput, "user");
			options.console.streamComplete();
		}

		const collectedText: string[] = [];
		const rawStdout: string[] = [];
		let resultText: string | null = null;
		const accumulatedText: Map<number, string> = new Map();
		let hasStreamedContent = false;
		let currentModel: string | null = null;
		let stderrData = "";
		const usageTracker = new UsageTracker();
		const limitTracker = new UsageLimitTracker();

		// Collect stderr
		if (proc.stderr) {
			proc.stderr.on("data", (chunk: Buffer) => {
				stderrData += chunk.toString("utf-8");
			});
			proc.stderr.on("error", () => {
				// Stream error during process execution; stderr data already captured
			});
		}

		// Process stdout
		let lineBuffer = "";

		if (proc.stdout) {
			proc.stdout.on("data", (chunk: Buffer) => {
				lineBuffer += chunk.toString("utf-8");
				const lines = lineBuffer.split("\n");
				// Keep the last partial line in the buffer
				lineBuffer = lines.pop() ?? "";

				for (const line of lines) {
					observeSignals(line, usageTracker, limitTracker);
					const event = adapter.parseStreamLine(line);
					if (!event) {
						// Accumulate raw stdout for non-streaming output paths
						if (line) rawStdout.push(line);
						continue;
					}

					// Track model across events
					if (event.model) {
						currentModel = event.model;
					}

					// When a new assistant turn starts, complete the previous one
					if (event.isNewTurn && hasStreamedContent && options.console) {
						options.console.streamComplete();
						hasStreamedContent = false;
						accumulatedText.clear();
					}

					// Handle user messages
					if (event.type === "user_text" && options.console) {
						if (hasStreamedContent) {
							options.console.streamComplete();
							hasStreamedContent = false;
						}
						if (event.text) {
							options.console.streamText(event.text, "user");
						}
						options.console.streamComplete();
					}

					// Stream text content
					if (event.type === "text" && event.text) {
						const idx = event.index ?? 0;
						const text = event.text;

						// Stream-event deltas are already incremental;
						// assistant (verbose) messages carry cumulative text.
						let delta: string;
						if (event.isDelta) {
							delta = text;
						} else {
							const prevText = accumulatedText.get(idx) ?? "";
							delta = text.startsWith(prevText) ? text.slice(prevText.length) : text;
							accumulatedText.set(idx, text);
						}

						if (delta) {
							if (options.printOutput && options.console) {
								options.console.streamText(delta, "assistant", currentModel);
								hasStreamedContent = true;
							} else {
								process.stdout.write(delta);
							}
							collectedText.push(delta);
						}
					}

					// Capture final result
					if (event.type === "result") {
						resultText = event.text ?? null;
					}

					// Handle errors
					if (event.type === "error") {
						// Errors are collected but don't stop processing
					}
				}
			});
		}

		if (proc.stdout) {
			proc.stdout.on("error", () => {
				// Stream error during process execution; stdout data already captured
			});
		}

		// Handle timeout
		let timeoutId: ReturnType<typeof setTimeout> | null = null;
		let timedOut = false;
		if (timeoutMs !== null) {
			timeoutId = setTimeout(() => {
				timedOut = true;
				killProcessTree(proc);
				proc.stdout?.destroy();
				proc.stderr?.destroy();
			}, timeoutMs);
		}

		proc.on("close", (code) => {
			if (timeoutId) clearTimeout(timeoutId);

			spawnDebug(options.outputDir, "CLOSE", {
				exitCode: code,
				stderrLength: stderrData.length,
				stderrPreview: stderrData.slice(0, 500),
				stdoutLines: rawStdout.length,
				collectedTextLength: collectedText.join("").length,
				hasResultText: resultText !== null,
			});

			// Process any remaining data in the line buffer
			if (lineBuffer.trim()) {
				observeSignals(lineBuffer, usageTracker, limitTracker);
				const event = adapter.parseStreamLine(lineBuffer);
				if (event && event.type === "result") {
					resultText = event.text ?? null;
				} else if (lineBuffer.trim()) {
					rawStdout.push(lineBuffer);
				}
			}

			if (options.printOutput && options.console && hasStreamedContent) {
				options.console.streamComplete();
			}

			const streamOutput = collectedText.join("");
			const finalOutput = resultText ?? (streamOutput || rawStdout.join("\n"));

			const result = adapter.buildFinalResult(code ?? 1, finalOutput, stderrData, options);
			const durationMs = runnerTimers.now() - startedAt;
			const usage = usageTracker.snapshot();

			// A usage limit ends the session: the CLI may still exit 0 with the
			// limit message as its result, so the limit wins over exit code.
			let usageLimit = limitTracker.limit;
			if (!usageLimit && !result.success && !timedOut) {
				const shortStdout = finalOutput.length < 2000 ? finalOutput : "";
				usageLimit =
					detectUsageLimitInText(`${stderrData}\n${shortStdout}`) ?? limitTracker.unconfirmedHint;
			}

			let endKind: RuntimeEndKind;
			if (timedOut) {
				endKind = timeoutKind;
			} else if (usageLimit) {
				endKind = "usage-limit";
			} else {
				endKind = result.success ? "completed" : "error";
			}

			resolve({
				...result,
				success: endKind === "completed" && result.success,
				endKind,
				durationMs,
				usage,
				usageLimit,
				timeoutMinutes: timedOut && timeoutMs !== null ? Math.round(timeoutMs / 60_000) : null,
			});
		});
	});
}

/** Feed one stdout line to the usage and limit trackers when it is a JSON event. */
function observeSignals(line: string, usage: UsageTracker, limits: UsageLimitTracker): void {
	const trimmed = line.trim();
	if (!trimmed.startsWith("{")) return;
	let data: unknown;
	try {
		data = JSON.parse(trimmed);
	} catch {
		return;
	}
	if (typeof data !== "object" || data === null || Array.isArray(data)) return;
	const record = data as Record<string, unknown>;
	usage.observe(record);
	limits.observe(record);
}
