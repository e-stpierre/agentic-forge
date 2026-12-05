/**
 * Runtime signals read from the stream: usage limits and token usage.
 *
 * Detection is runtime-agnostic. It looks at the parsed JSON events of the
 * Claude CLI (`stream-json`) and the Codex CLI (`--json`), and falls back to
 * the plain-text limit messages both CLIs print.
 */

// --- Types ---

/** A usage limit (quota) reported by the runtime. */
export interface UsageLimitInfo {
	/** When the limit resets (epoch milliseconds), or null when unknown. */
	resetsAt: number | null;
	/** Limit type when reported (e.g. "five_hour", "seven_day"). */
	limitType: string | null;
	/** Human-readable message from the runtime. */
	message: string;
}

/** Token usage of one runtime session. */
export interface TokenUsage {
	/** Uncached input tokens, summed over the session. */
	inputTokens: number;
	/** Output tokens, summed over the session. */
	outputTokens: number;
	/** Cache-read input tokens, summed over the session. */
	cacheReadTokens: number;
	/** Cache-write input tokens, summed over the session. */
	cacheCreationTokens: number;
	/** Largest context of a single model call of the main session. */
	peakContextTokens: number;
	/** API-equivalent cost reported by the runtime, when available. */
	costUsd: number | null;
	/** Number of turns reported by the runtime, when available. */
	turns: number | null;
}

/** Policy for waiting out a usage limit. */
export interface UsageLimitPolicy {
	/** Wait for the limit to reset and retry the call. */
	wait: boolean;
	/** Longest single wait; a later reset stops the workflow instead. null: no cap. */
	maxWaitMinutes: number | null;
	/** Extra minutes added after the reset time. */
	bufferMinutes: number;
	/** Wait used when the reset time cannot be read. */
	fallbackWaitMinutes: number;
}

export const DEFAULT_USAGE_LIMIT_POLICY: UsageLimitPolicy = {
	wait: true,
	maxWaitMinutes: 360,
	bufferMinutes: 5,
	fallbackWaitMinutes: 30,
};

// --- Helpers ---

function asRecord(value: unknown): Record<string, unknown> | null {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function asNumber(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** Convert an epoch value in seconds or milliseconds to milliseconds. */
function toEpochMs(value: unknown): number | null {
	if (typeof value === "number" && Number.isFinite(value) && value > 0) {
		return value < 1e12 ? value * 1000 : value;
	}
	if (typeof value === "string" && value) {
		if (/^\d+$/.test(value)) return toEpochMs(Number(value));
		const parsed = Date.parse(value);
		return Number.isNaN(parsed) ? null : parsed;
	}
	return null;
}

/** Collect the text blocks of an assistant message, a result, or an error event. */
function eventText(data: Record<string, unknown>): string {
	const parts: string[] = [];
	if (typeof data.result === "string") parts.push(data.result);
	if (typeof data.message === "string") parts.push(data.message);
	const error = asRecord(data.error);
	if (error && typeof error.message === "string") parts.push(error.message);
	const message = asRecord(data.message);
	if (message && Array.isArray(message.content)) {
		for (const block of message.content) {
			const b = asRecord(block);
			if (b && b.type === "text" && typeof b.text === "string") parts.push(b.text);
		}
	}
	return parts.join("\n");
}

// --- Usage limit detection ---

const LIMIT_TEXT_PATTERN =
	/(hit your (?:[\w-]+ )?(?:usage )?limit|usage limit reached|usage_limit_reached)/i;

/**
 * Read a rejected Claude rate limit status (`rate_limit_event`).
 *
 * This is a hint, not proof: the CLI can still continue on overage credits.
 * It supplies the reset time when an error event or a failed exit confirms
 * the limit.
 */
export function readRejectedRateLimit(data: Record<string, unknown>): UsageLimitInfo | null {
	const info = asRecord(data.rate_limit_info);
	if (!info || info.status !== "rejected") return null;
	return {
		resetsAt: toEpochMs(info.resetsAt),
		limitType: typeof info.rateLimitType === "string" ? info.rateLimitType : null,
		message: "Usage limit reached",
	};
}

/**
 * Detect a usage limit in one parsed stream event that ended the session.
 *
 * Recognized shapes:
 * - Claude error message with `apiErrorParams.rate_limit_info.status: "rejected"`,
 *   `error: "rate_limit"` or `apiError: "usage_limit_reached"`
 * - Codex `error` / `turn.failed` events with a usage limit message or `resets_*` fields
 * - Any error or error result whose text matches the CLIs' limit messages
 */
export function detectUsageLimit(
	data: Record<string, unknown>,
	now: number = Date.now(),
): UsageLimitInfo | null {
	const text = eventText(data);

	// Structured rate limit info attached to an API error (Claude)
	const infos = [
		asRecord(asRecord(data.apiErrorParams)?.rate_limit_info),
		asRecord(data.quotaLimits),
	];
	for (const info of infos) {
		if (info && info.status === "rejected") {
			return {
				resetsAt: toEpochMs(info.resetsAt) ?? parseResetTime(text, now),
				limitType: typeof info.rateLimitType === "string" ? info.rateLimitType : null,
				message: text || "Usage limit reached",
			};
		}
	}

	// Structured error fields (Claude and Codex)
	const error = asRecord(data.error);
	const flagged =
		data.apiError === "usage_limit_reached" ||
		data.error === "rate_limit" ||
		error?.type === "usage_limit_reached" ||
		error?.code === "usage_limit_reached";
	if (flagged || (text && LIMIT_TEXT_PATTERN.test(text) && isErrorEvent(data))) {
		const resetsAt =
			toEpochMs(error?.resets_at) ??
			toEpochMs(data.resets_at) ??
			secondsFromNow(error?.resets_in_seconds ?? data.resets_in_seconds, now) ??
			parseResetTime(text, now);
		return {
			resetsAt,
			limitType: null,
			message: text || "Usage limit reached",
		};
	}

	return null;
}

/** True when the event reports an error rather than model output. */
function isErrorEvent(data: Record<string, unknown>): boolean {
	if (data.type === "error" || data.type === "turn.failed") return true;
	if (data.type === "result" && data.is_error === true) return true;
	if (data.isApiErrorMessage === true) return true;
	return data.error !== undefined && data.error !== null;
}

function secondsFromNow(value: unknown, now: number): number | null {
	return typeof value === "number" && Number.isFinite(value) && value >= 0
		? now + value * 1000
		: null;
}

/**
 * Detect a usage limit in raw text (stderr or a non-JSON stdout line).
 * Only the CLIs' explicit limit messages match, not generic rate-limit errors.
 */
export function detectUsageLimitInText(
	text: string,
	now: number = Date.now(),
): UsageLimitInfo | null {
	if (!text || !LIMIT_TEXT_PATTERN.test(text)) return null;
	const line =
		text
			.split(/\r?\n/)
			.find((l) => LIMIT_TEXT_PATTERN.test(l))
			?.trim() ?? text.trim();
	return { resetsAt: parseResetTime(text, now), limitType: null, message: line };
}

/** Tracks usage limit signals over the events of one session. */
export class UsageLimitTracker {
	private hint: UsageLimitInfo | null = null;
	private confirmed: UsageLimitInfo | null = null;

	observe(data: Record<string, unknown>, now: number = Date.now()): void {
		const hint = readRejectedRateLimit(data);
		if (hint) {
			this.hint = hint;
			return;
		}
		const limit = detectUsageLimit(data, now);
		if (limit && !this.confirmed) this.confirmed = limit;
	}

	/** The confirmed limit, with the reset time and type filled from the hint when missing. */
	get limit(): UsageLimitInfo | null {
		if (!this.confirmed) return null;
		return {
			resetsAt: this.confirmed.resetsAt ?? this.hint?.resetsAt ?? null,
			limitType: this.confirmed.limitType ?? this.hint?.limitType ?? null,
			message: this.confirmed.message,
		};
	}

	/** A rejected rate limit status seen without a confirming error. */
	get unconfirmedHint(): UsageLimitInfo | null {
		return this.confirmed ? null : this.hint;
	}
}

// --- Reset time parsing ---

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/**
 * Parse the reset time out of a limit message. Returns epoch milliseconds or null.
 *
 * Supported forms:
 * - `Claude AI usage limit reached|1733300000` (epoch seconds after a pipe)
 * - `resets 2:30am (America/Toronto)` and `resets Dec 7, 2:30am (America/Toronto)`
 * - `try again in 2 hours 5 minutes` / `try again in 3 days 1 hour`
 * - `try again at 9:41 PM` (local time)
 */
export function parseResetTime(text: string, now: number = Date.now()): number | null {
	if (!text) return null;

	const pipe = /limit reached\|(\d{9,13})/i.exec(text);
	if (pipe) return toEpochMs(Number(pipe[1]));

	const resets =
		/resets\s+(?:(?:at|on)\s+)?(?:([a-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*(?:\(([^)]+)\))?/i.exec(
			text,
		);
	if (resets) {
		const [, mon, day, hourStr, minStr, ampm, tz] = resets;
		const hour = to24Hour(Number(hourStr), ampm);
		const minute = minStr ? Number(minStr) : 0;
		const monthIdx = mon ? MONTHS.indexOf(mon.toLowerCase()) : -1;
		const result = nextWallTime(
			now,
			hour,
			minute,
			tz?.trim() || null,
			monthIdx >= 0 ? monthIdx : null,
			day ? Number(day) : null,
		);
		if (result !== null) return result;
	}

	const inMatch = /try again in\s+([^.\n]+)/i.exec(text);
	if (inMatch) {
		const span = inMatch[1];
		let ms = 0;
		for (const m of span.matchAll(/(\d+)\s*(day|hour|hr|minute|min|second|sec)s?/gi)) {
			const n = Number(m[1]);
			const unit = m[2].toLowerCase();
			if (unit.startsWith("day")) ms += n * 86_400_000;
			else if (unit.startsWith("h")) ms += n * 3_600_000;
			else if (unit.startsWith("m")) ms += n * 60_000;
			else ms += n * 1000;
		}
		if (ms > 0) return now + ms;
	}

	const atMatch = /try again at\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i.exec(text);
	if (atMatch) {
		const hour = to24Hour(Number(atMatch[1]), atMatch[3]);
		const minute = atMatch[2] ? Number(atMatch[2]) : 0;
		return nextWallTime(now, hour, minute, null, null, null);
	}

	return null;
}

function to24Hour(hour: number, ampm: string | undefined): number {
	if (!ampm) return hour;
	const pm = ampm.toLowerCase() === "pm";
	if (hour === 12) return pm ? 12 : 0;
	return pm ? hour + 12 : hour;
}

/** Wall-clock parts of an instant in a time zone (null zone = local). */
function wallParts(instant: number, timeZone: string | null): number[] {
	if (!timeZone) {
		const d = new Date(instant);
		return [d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes()];
	}
	const fmt = new Intl.DateTimeFormat("en-US", {
		timeZone,
		year: "numeric",
		month: "numeric",
		day: "numeric",
		hour: "numeric",
		minute: "numeric",
		hourCycle: "h23",
	});
	const parts: Record<string, number> = {};
	for (const p of fmt.formatToParts(new Date(instant))) {
		if (p.type !== "literal") parts[p.type] = Number(p.value);
	}
	return [parts.year, parts.month - 1, parts.day, parts.hour % 24, parts.minute];
}

/** Convert a wall-clock time in a zone (null = local) to an epoch instant. */
function wallToInstant(
	year: number,
	month: number,
	day: number,
	hour: number,
	minute: number,
	timeZone: string | null,
): number {
	if (!timeZone) return new Date(year, month, day, hour, minute).getTime();
	const target = Date.UTC(year, month, day, hour, minute);
	let guess = target;
	// Two passes settle the zone offset, including across DST changes
	for (let i = 0; i < 2; i++) {
		const [y, mo, d, h, mi] = wallParts(guess, timeZone);
		guess += target - Date.UTC(y, mo, d, h, mi);
	}
	return guess;
}

/** Next occurrence of a wall-clock time after `now`, or null for an invalid zone. */
function nextWallTime(
	now: number,
	hour: number,
	minute: number,
	timeZone: string | null,
	month: number | null,
	day: number | null,
): number | null {
	if (hour > 23 || minute > 59) return null;
	try {
		const [y, mo, d] = wallParts(now, timeZone);
		if (month !== null && day !== null) {
			let candidate = wallToInstant(y, month, day, hour, minute, timeZone);
			if (candidate <= now - 86_400_000) {
				candidate = wallToInstant(y + 1, month, day, hour, minute, timeZone);
			}
			return candidate;
		}
		let candidate = wallToInstant(y, mo, d, hour, minute, timeZone);
		if (candidate <= now) {
			candidate = wallToInstant(y, mo, d + 1, hour, minute, timeZone);
		}
		return candidate;
	} catch {
		// Unknown time zone
		return null;
	}
}

// --- Wait planning ---

export interface UsageLimitWaitPlan {
	/** True when the caller should wait and retry. */
	wait: boolean;
	/** Milliseconds to wait (when wait is true). */
	waitMs: number;
	/** Epoch milliseconds the call resumes at (when wait is true). */
	resumeAt: number;
	/** Why the wait was skipped (when wait is false). */
	reason: string | null;
}

/** Decide whether and how long to wait for a usage limit to reset. */
export function planUsageLimitWait(
	limit: UsageLimitInfo,
	policy: UsageLimitPolicy,
	now: number = Date.now(),
	deadline: number | null = null,
): UsageLimitWaitPlan {
	const noWait = (reason: string): UsageLimitWaitPlan => ({
		wait: false,
		waitMs: 0,
		resumeAt: 0,
		reason,
	});
	if (!policy.wait) return noWait("usage limit waiting is disabled (usageLimit.wait: false)");

	const waitMs =
		limit.resetsAt !== null
			? Math.max(0, limit.resetsAt - now) + policy.bufferMinutes * 60_000
			: policy.fallbackWaitMinutes * 60_000;
	const resumeAt = now + waitMs;

	if (policy.maxWaitMinutes !== null && waitMs > policy.maxWaitMinutes * 60_000) {
		return noWait(
			`the limit resets after the maximum wait of ${policy.maxWaitMinutes} min (usageLimit.maxWaitMinutes)`,
		);
	}
	if (deadline !== null && resumeAt >= deadline) {
		return noWait("the limit resets after the workflow timeout");
	}
	return { wait: true, waitMs, resumeAt, reason: null };
}

/**
 * Note prepended to a prompt that runs again after its earlier run was cut off
 * (a usage limit, the workflow timeout). The agent starts in a fresh session:
 * the note tells it the earlier work is in the working tree, and that the gap
 * was idle, so a tool that measures elapsed time can leave it out.
 */
export function buildInterruptionNote(reason: string, stoppedAt: Date, resumedAt: Date): string {
	const idleMinutes = Math.max(0, Math.round((resumedAt.getTime() - stoppedAt.getTime()) / 60_000));
	return `## Resumed after an interruption

An earlier run of this same prompt was stopped at ${stoppedAt.toISOString()} (${reason}) and this run started at ${resumedAt.toISOString()}, ${idleMinutes} min later, in a fresh session. Nothing ran in between: those ${idleMinutes} min were idle, not time spent on the task. The earlier run's work is in the working tree, its commits and any state files it wrote: continue from there instead of starting over. When a tool resumes a run it tracks (for example with a \`--resume\` option), resume it.

---

`;
}

/** Read the usage limit policy from config (`usageLimit` section). */
export function getUsageLimitPolicy(config: Record<string, unknown>): UsageLimitPolicy {
	const section = asRecord(config.usageLimit) ?? {};
	const num = (key: keyof UsageLimitPolicy, fallback: number): number => {
		const value = section[key];
		return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
	};
	return {
		wait: typeof section.wait === "boolean" ? section.wait : DEFAULT_USAGE_LIMIT_POLICY.wait,
		// null lifts the cap: wait for any reset, a weekly one included
		maxWaitMinutes:
			section.maxWaitMinutes === null
				? null
				: num("maxWaitMinutes", DEFAULT_USAGE_LIMIT_POLICY.maxWaitMinutes ?? 0),
		bufferMinutes: num("bufferMinutes", DEFAULT_USAGE_LIMIT_POLICY.bufferMinutes),
		fallbackWaitMinutes: num("fallbackWaitMinutes", DEFAULT_USAGE_LIMIT_POLICY.fallbackWaitMinutes),
	};
}

// --- Token usage tracking ---

/** Accumulates token usage from stream events of one session. */
export class UsageTracker {
	private inputTokens = 0;
	private outputTokens = 0;
	private cacheReadTokens = 0;
	private cacheCreationTokens = 0;
	private peakContextTokens = 0;
	private costUsd: number | null = null;
	private turns: number | null = null;
	private finalTotals = false;
	private seen = false;

	/** Read token usage from one parsed stream event. */
	observe(data: Record<string, unknown>): void {
		// Claude assistant message: per-call usage. Only the main session
		// (no parent tool use) counts toward the peak context.
		if (data.type === "assistant") {
			const usage = asRecord(asRecord(data.message)?.usage);
			if (usage && !data.parent_tool_use_id) {
				const context =
					asNumber(usage.input_tokens) +
					asNumber(usage.cache_read_input_tokens) +
					asNumber(usage.cache_creation_input_tokens);
				this.peakContextTokens = Math.max(this.peakContextTokens, context);
				this.seen = true;
			}
			return;
		}

		// Claude result: session totals
		if (data.type === "result") {
			const usage = asRecord(data.usage);
			if (usage) {
				this.inputTokens = asNumber(usage.input_tokens);
				this.outputTokens = asNumber(usage.output_tokens);
				this.cacheReadTokens = asNumber(usage.cache_read_input_tokens);
				this.cacheCreationTokens = asNumber(usage.cache_creation_input_tokens);
				this.finalTotals = true;
				this.seen = true;
			}
			if (typeof data.total_cost_usd === "number") this.costUsd = data.total_cost_usd;
			if (typeof data.num_turns === "number") this.turns = data.num_turns;
			return;
		}

		// Codex turn completion: per-turn usage, cached tokens are part of input
		if (data.type === "turn.completed" && !this.finalTotals) {
			const usage = asRecord(data.usage);
			if (usage) {
				const cached = asNumber(usage.cached_input_tokens);
				const input = asNumber(usage.input_tokens);
				this.inputTokens += Math.max(0, input - cached);
				this.cacheReadTokens += cached;
				this.outputTokens += asNumber(usage.output_tokens);
				this.peakContextTokens = Math.max(this.peakContextTokens, input);
				this.turns = (this.turns ?? 0) + 1;
				this.seen = true;
			}
		}
	}

	/** The usage seen so far, or null when the stream reported none. */
	snapshot(): TokenUsage | null {
		if (!this.seen) return null;
		return {
			inputTokens: this.inputTokens,
			outputTokens: this.outputTokens,
			cacheReadTokens: this.cacheReadTokens,
			cacheCreationTokens: this.cacheCreationTokens,
			peakContextTokens: this.peakContextTokens,
			costUsd: this.costUsd,
			turns: this.turns,
		};
	}
}

// --- Formatting ---

/** Format a token count as e.g. "238.8k" or "1.44M". */
export function formatTokens(n: number): string {
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
	if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
	return String(n);
}

/** One-line summary of token usage for logs and console output. */
export function formatUsage(usage: TokenUsage | null | undefined): string {
	if (!usage) return "no usage reported";
	const parts = [
		`peak context ${formatTokens(usage.peakContextTokens)}`,
		`output ${formatTokens(usage.outputTokens)}`,
		`cache reads ${formatTokens(usage.cacheReadTokens)}`,
	];
	if (usage.costUsd !== null) parts.push(`$${usage.costUsd.toFixed(2)}`);
	return parts.join(", ");
}
