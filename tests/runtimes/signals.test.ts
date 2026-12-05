import { describe, expect, it } from "vitest";
import {
	DEFAULT_USAGE_LIMIT_POLICY,
	UsageLimitTracker,
	UsageTracker,
	buildInterruptionNote,
	detectUsageLimit,
	detectUsageLimitInText,
	formatUsage,
	getUsageLimitPolicy,
	parseResetTime,
	planUsageLimitWait,
	readRejectedRateLimit,
} from "../../src/runtimes/signals.js";

// 2026-12-04T07:23:00Z
const NOW = Date.UTC(2026, 11, 4, 7, 23);
// 2026-12-04T07:30:00Z (2:30am in America/Toronto, UTC-5)
const RESET = Date.UTC(2026, 11, 4, 7, 30);

describe("detectUsageLimit", () => {
	it("reads the Claude API error message with apiErrorParams", () => {
		const limit = detectUsageLimit(
			{
				type: "assistant",
				message: {
					content: [
						{
							type: "text",
							text: "You've hit your 5-hour limit \u00b7 resets 2:30am (America/Toronto) \u00b7 out of usage credits",
						},
					],
				},
				apiError: "usage_limit_reached",
				apiErrorParams: {
					rate_limit_info: {
						status: "rejected",
						resetsAt: RESET / 1000,
						rateLimitType: "five_hour",
					},
				},
				error: "rate_limit",
				isApiErrorMessage: true,
			},
			NOW,
		);
		expect(limit).not.toBeNull();
		expect(limit?.resetsAt).toBe(RESET);
		expect(limit?.limitType).toBe("five_hour");
		expect(limit?.message).toContain("5-hour limit");
	});

	it("reads an assistant message flagged with error rate_limit and parses the text reset", () => {
		const limit = detectUsageLimit(
			{
				type: "assistant",
				error: "rate_limit",
				message: {
					content: [
						{
							type: "text",
							text: "You've hit your 5-hour limit \u00b7 resets 2:30am (America/Toronto)",
						},
					],
				},
			},
			NOW,
		);
		expect(limit?.resetsAt).toBe(RESET);
	});

	it("reads a Claude error result", () => {
		const limit = detectUsageLimit(
			{ type: "result", is_error: true, result: "Claude AI usage limit reached|1796369400" },
			NOW,
		);
		expect(limit?.resetsAt).toBe(1796369400 * 1000);
	});

	it("reads a Codex error event with resets_in_seconds", () => {
		const limit = detectUsageLimit(
			{
				type: "turn.failed",
				error: {
					type: "usage_limit_reached",
					message: "You've hit your usage limit.",
					resets_in_seconds: 600,
				},
			},
			NOW,
		);
		expect(limit?.resetsAt).toBe(NOW + 600_000);
	});

	it("reads a Codex error message with a relative reset", () => {
		const limit = detectUsageLimit(
			{ type: "error", message: "You've hit your usage limit. Try again in 2 hours 5 minutes." },
			NOW,
		);
		expect(limit?.resetsAt).toBe(NOW + (2 * 60 + 5) * 60_000);
	});

	it("ignores model output that mentions a usage limit", () => {
		const limit = detectUsageLimit(
			{
				type: "assistant",
				message: {
					content: [{ type: "text", text: "Handle usage_limit_reached when you hit your limit" }],
				},
			},
			NOW,
		);
		expect(limit).toBeNull();
	});

	it("ignores a successful result", () => {
		expect(detectUsageLimit({ type: "result", is_error: false, result: "done" }, NOW)).toBeNull();
	});
});

describe("readRejectedRateLimit", () => {
	it("reads a rejected rate_limit_event", () => {
		const hint = readRejectedRateLimit({
			type: "rate_limit_event",
			rate_limit_info: { status: "rejected", resetsAt: RESET / 1000, rateLimitType: "seven_day" },
		});
		expect(hint?.resetsAt).toBe(RESET);
		expect(hint?.limitType).toBe("seven_day");
	});

	it("ignores allowed statuses", () => {
		expect(
			readRejectedRateLimit({
				type: "rate_limit_event",
				rate_limit_info: { status: "allowed_warning", resetsAt: RESET / 1000 },
			}),
		).toBeNull();
	});
});

describe("UsageLimitTracker", () => {
	it("does not report a hint alone as a limit", () => {
		const tracker = new UsageLimitTracker();
		tracker.observe({
			type: "rate_limit_event",
			rate_limit_info: { status: "rejected", resetsAt: RESET / 1000 },
		});
		expect(tracker.limit).toBeNull();
		expect(tracker.unconfirmedHint?.resetsAt).toBe(RESET);
	});

	it("fills the reset time of a confirmed limit from the hint", () => {
		const tracker = new UsageLimitTracker();
		tracker.observe({
			type: "rate_limit_event",
			rate_limit_info: { status: "rejected", resetsAt: RESET / 1000, rateLimitType: "five_hour" },
		});
		tracker.observe({ type: "result", is_error: true, result: "You've hit your limit" }, NOW);
		expect(tracker.limit?.resetsAt).toBe(RESET);
		expect(tracker.limit?.limitType).toBe("five_hour");
		expect(tracker.unconfirmedHint).toBeNull();
	});
});

describe("detectUsageLimitInText", () => {
	it("finds the limit line in stderr", () => {
		const limit = detectUsageLimitInText(
			"some log\nYou've hit your weekly limit \u00b7 resets Dec 7, 2:30am (America/Toronto)\n",
			NOW,
		);
		expect(limit?.message).toBe(
			"You've hit your weekly limit \u00b7 resets Dec 7, 2:30am (America/Toronto)",
		);
		expect(limit?.resetsAt).toBe(Date.UTC(2026, 11, 7, 7, 30));
	});

	it("ignores generic errors", () => {
		expect(detectUsageLimitInText("Error: 529 overloaded", NOW)).toBeNull();
	});
});

describe("parseResetTime", () => {
	it("rolls a past wall time over to the next day", () => {
		// 2:30am Toronto already passed at 08:00 UTC (3:00am Toronto)
		const now = Date.UTC(2026, 11, 4, 8, 0);
		expect(parseResetTime("resets 2:30am (America/Toronto)", now)).toBe(
			Date.UTC(2026, 11, 5, 7, 30),
		);
	});

	it("handles a time zone in daylight saving time", () => {
		// July: Toronto is UTC-4
		const now = Date.UTC(2026, 6, 1, 4, 0);
		expect(parseResetTime("resets 2am (America/Toronto)", now)).toBe(Date.UTC(2026, 6, 1, 6, 0));
	});

	it("returns null for an unknown time zone", () => {
		expect(parseResetTime("resets 2:30am (Not/AZone)", NOW)).toBeNull();
	});

	it("returns null when no reset is given", () => {
		expect(parseResetTime("You've hit your limit", NOW)).toBeNull();
	});
});

describe("planUsageLimitWait", () => {
	const policy = { ...DEFAULT_USAGE_LIMIT_POLICY };

	it("waits until the reset plus the buffer", () => {
		const plan = planUsageLimitWait({ resetsAt: RESET, limitType: null, message: "" }, policy, NOW);
		expect(plan.wait).toBe(true);
		expect(plan.waitMs).toBe(7 * 60_000 + 5 * 60_000);
		expect(plan.resumeAt).toBe(NOW + 12 * 60_000);
	});

	it("uses the fallback wait when the reset is unknown", () => {
		const plan = planUsageLimitWait({ resetsAt: null, limitType: null, message: "" }, policy, NOW);
		expect(plan.waitMs).toBe(30 * 60_000);
	});

	it("does not wait past the maximum wait", () => {
		const plan = planUsageLimitWait(
			{ resetsAt: NOW + 3 * 86_400_000, limitType: "seven_day", message: "" },
			policy,
			NOW,
		);
		expect(plan.wait).toBe(false);
		expect(plan.reason).toContain("maxWaitMinutes");
	});

	it("does not wait past the workflow deadline", () => {
		const plan = planUsageLimitWait(
			{ resetsAt: RESET, limitType: null, message: "" },
			policy,
			NOW,
			NOW + 60_000,
		);
		expect(plan.wait).toBe(false);
		expect(plan.reason).toContain("workflow timeout");
	});

	it("waits for any reset when maxWaitMinutes is null", () => {
		const resetsAt = NOW + 3 * 86_400_000;
		const plan = planUsageLimitWait(
			{ resetsAt, limitType: "seven_day", message: "" },
			{ ...policy, maxWaitMinutes: null },
			NOW,
		);
		expect(plan.wait).toBe(true);
		expect(plan.resumeAt).toBe(resetsAt + 5 * 60_000);
	});

	it("does not wait when waiting is disabled", () => {
		const plan = planUsageLimitWait(
			{ resetsAt: RESET, limitType: null, message: "" },
			{ ...policy, wait: false },
			NOW,
		);
		expect(plan.wait).toBe(false);
	});
});

describe("getUsageLimitPolicy", () => {
	it("returns the defaults without a usageLimit section", () => {
		expect(getUsageLimitPolicy({})).toEqual(DEFAULT_USAGE_LIMIT_POLICY);
	});

	it("reads overrides and ignores invalid values", () => {
		expect(
			getUsageLimitPolicy({ usageLimit: { wait: false, maxWaitMinutes: 60, bufferMinutes: -1 } }),
		).toEqual({ ...DEFAULT_USAGE_LIMIT_POLICY, wait: false, maxWaitMinutes: 60 });
	});

	it("reads a null maxWaitMinutes as no cap", () => {
		expect(getUsageLimitPolicy({ usageLimit: { maxWaitMinutes: null } }).maxWaitMinutes).toBeNull();
	});
});

describe("buildInterruptionNote", () => {
	it("names the stop, the resume and the idle minutes", () => {
		const note = buildInterruptionNote(
			"usage limit",
			new Date("2026-12-05T08:32:00Z"),
			new Date("2026-12-05T17:32:00Z"),
		);
		expect(note).toContain("stopped at 2026-12-05T08:32:00.000Z (usage limit)");
		expect(note).toContain("started at 2026-12-05T17:32:00.000Z, 540 min later");
		expect(note).toContain("those 540 min were idle");
	});
});

describe("UsageTracker", () => {
	it("reads Claude peak context from main-session messages and totals from the result", () => {
		const tracker = new UsageTracker();
		tracker.observe({
			type: "assistant",
			parent_tool_use_id: null,
			message: {
				usage: {
					input_tokens: 10,
					cache_read_input_tokens: 90_000,
					cache_creation_input_tokens: 1000,
				},
			},
		});
		tracker.observe({
			type: "assistant",
			parent_tool_use_id: "toolu_1",
			message: {
				usage: {
					input_tokens: 10,
					cache_read_input_tokens: 500_000,
					cache_creation_input_tokens: 0,
				},
			},
		});
		tracker.observe({
			type: "result",
			usage: {
				input_tokens: 50,
				output_tokens: 4000,
				cache_read_input_tokens: 1_200_000,
				cache_creation_input_tokens: 20_000,
			},
			total_cost_usd: 1.5,
			num_turns: 12,
		});
		expect(tracker.snapshot()).toEqual({
			inputTokens: 50,
			outputTokens: 4000,
			cacheReadTokens: 1_200_000,
			cacheCreationTokens: 20_000,
			peakContextTokens: 91_010,
			costUsd: 1.5,
			turns: 12,
		});
	});

	it("sums Codex turn usage", () => {
		const tracker = new UsageTracker();
		tracker.observe({
			type: "turn.completed",
			usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 50 },
		});
		tracker.observe({
			type: "turn.completed",
			usage: { input_tokens: 3000, cached_input_tokens: 2000, output_tokens: 70 },
		});
		const usage = tracker.snapshot();
		expect(usage?.inputTokens).toBe(1200);
		expect(usage?.cacheReadTokens).toBe(2800);
		expect(usage?.outputTokens).toBe(120);
		expect(usage?.peakContextTokens).toBe(3000);
		expect(usage?.turns).toBe(2);
	});

	it("returns null when no usage was seen", () => {
		expect(new UsageTracker().snapshot()).toBeNull();
	});

	it("formats usage for logs", () => {
		expect(
			formatUsage({
				inputTokens: 0,
				outputTokens: 90_200,
				cacheReadTokens: 17_010_000,
				cacheCreationTokens: 0,
				peakContextTokens: 238_800,
				costUsd: null,
				turns: null,
			}),
		).toBe("peak context 238.8k, output 90.2k, cache reads 17.01M");
	});
});
