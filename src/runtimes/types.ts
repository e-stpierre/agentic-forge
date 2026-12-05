/** Runtime abstraction types for multi-runtime support. */

import type { ConsoleOutput } from "../console.js";
import type { TokenUsage, UsageLimitInfo, UsageLimitPolicy } from "./signals.js";

/** Supported runtime identifiers. */
export type RuntimeId = "claude" | "codex";

/** Why a runtime call ended. */
export type RuntimeEndKind =
	| "completed"
	| "error"
	| "timeout"
	| "workflow-timeout"
	| "usage-limit"
	| "spawn-error";

/** Notice emitted by the runner (usage limit waits), for the caller's log. */
export type RuntimeNotice = (level: "info" | "warning", message: string) => void;

/** Options passed to runtime execution. */
export interface RuntimeRunOptions {
	prompt: string;
	cwd?: string | null;
	model?: string;
	/** Step timeout in seconds. null or undefined: no step timeout. */
	timeout?: number | null;
	/** Workflow deadline (epoch milliseconds). null or undefined: no workflow timeout. */
	deadline?: number | null;
	/**
	 * Usage limit policy. Undefined uses the default policy (wait with a cap);
	 * null disables waiting, so the call returns with `usageLimit` set.
	 */
	usageLimit?: UsageLimitPolicy | null;
	/** Receives usage limit notices for the caller's log. */
	onNotice?: RuntimeNotice | null;
	printOutput?: boolean;
	skipPermissions?: boolean;
	allowedTools?: string[] | null;
	console?: ConsoleOutput | null;
	appendSystemPrompt?: boolean;
	workflowId?: string | null;
	outputDir?: string | null;
	/** Codex sandbox mode (e.g., "workspace-write", "read-only", "danger-full-access"). */
	sandbox?: string | null;
}

/** Result from runtime execution. */
export interface RuntimeResult {
	returncode: number;
	stdout: string;
	stderr: string;
	prompt: string;
	cwd: string | null;
	model: string | null;
	success: boolean;
	sessionOutput: SessionOutput;
	/** Why the call ended (set by the process runner). */
	endKind?: RuntimeEndKind;
	/** Wall-clock duration of the call in milliseconds (set by the process runner). */
	durationMs?: number;
	/** Usage limit reported by the runtime, when the call hit one. */
	usageLimit?: UsageLimitInfo | null;
	/** Token usage reported by the runtime stream, when available. */
	usage?: TokenUsage | null;
	/** Timeout that ended the call, in minutes (for timeout end kinds). */
	timeoutMinutes?: number | null;
}

/** Parsed streaming event, normalized across runtimes. */
export interface StreamEvent {
	type: "text" | "user_text" | "model_info" | "result" | "error";
	text?: string;
	model?: string;
	index?: number;
	/** True when this event starts a new assistant turn (triggers streamComplete). */
	isNewTurn?: boolean;
	/** True when text is an incremental delta; false/undefined for cumulative text. */
	isDelta?: boolean;
}

/** Command descriptor returned by adapter.buildCommand(). */
export interface RuntimeCommand {
	executable: string;
	args: string[];
	env?: Record<string, string>; // extra env vars (merged with process.env)
	stdinInput: string; // prompt text piped to stdin
}

/**
 * Runtime adapter interface.
 *
 * Adapters own command construction and output parsing.
 * Process spawning/streaming is handled by the shared process runner.
 */
export interface RuntimeAdapter {
	readonly id: RuntimeId;
	readonly executableName: string;
	/**
	 * Default model for this runtime, used when no explicit model is configured.
	 * `null` means "pass no --model flag" and let the CLI pick its own default,
	 * which is the correct behavior for runtimes without version-agnostic aliases.
	 */
	readonly defaultModel: string | null;
	checkAvailable(): boolean;
	buildCommand(options: RuntimeRunOptions): RuntimeCommand;
	parseStreamLine(line: string): StreamEvent | null;
	buildFinalResult(
		returncode: number,
		stdout: string,
		stderr: string,
		options: RuntimeRunOptions,
	): RuntimeResult;
}

/** Session output extracted from runtime response. */
export class SessionOutput {
	sessionId: string | null;
	isSuccess: boolean;
	context: string;
	extra: Record<string, unknown>;
	rawJson: Record<string, unknown> | null;

	constructor(
		sessionId: string | null = null,
		isSuccess = false,
		context = "",
		extra: Record<string, unknown> = {},
		rawJson: Record<string, unknown> | null = null,
	) {
		this.sessionId = sessionId;
		this.isSuccess = isSuccess;
		this.context = context;
		this.extra = extra;
		this.rawJson = rawJson;
	}

	/**
	 * Extract the session output JSON from stdout.
	 *
	 * Looks for the last JSON block that contains the required base keys
	 * (sessionId, isSuccess, context).
	 */
	static fromStdout(stdout: string): SessionOutput {
		if (!stdout) {
			return new SessionOutput(null, false, "No output received from session");
		}

		// Find all JSON blocks in code blocks
		const jsonPattern = /```(?:json)?\s*(\{[^`]*\})\s*```/gs;
		const codeBlockMatches = [...stdout.matchAll(jsonPattern)].map((m) => m[1]);

		// Also look for bare JSON objects with sessionId
		const bareJsonPattern = /\{[^{}]*"sessionId"[^{}]*\}/gs;
		const bareMatches = [...stdout.matchAll(bareJsonPattern)].map((m) => m[0]);

		const allMatches = [...codeBlockMatches, ...bareMatches];

		// Try to parse each match, starting from the last (most recent)
		for (let i = allMatches.length - 1; i >= 0; i--) {
			try {
				const data = JSON.parse(allMatches[i]) as Record<string, unknown>;
				if ("sessionId" in data && "isSuccess" in data && "context" in data) {
					const extra: Record<string, unknown> = {};
					for (const [k, v] of Object.entries(data)) {
						if (k !== "sessionId" && k !== "isSuccess" && k !== "context") {
							extra[k] = v;
						}
					}
					return new SessionOutput(
						data.sessionId as string | null,
						Boolean(data.isSuccess),
						(data.context as string) ?? "",
						extra,
						data,
					);
				}
			} catch {
				// Invalid JSON, try next match
			}
		}

		return new SessionOutput(null, false, "No valid session output JSON found in response");
	}
}
