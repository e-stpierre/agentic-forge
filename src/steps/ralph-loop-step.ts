/** Ralph loop step executor. */

import { getSandboxMode } from "../config.js";
import type { ConsoleOutput } from "../console.js";
import { extractSummary } from "../console.js";
import type { WorkflowLogger } from "../logging/logger.js";
import { getOutputDir } from "../paths.js";
import { WORKFLOW_STATUS, updateStepCompleted, updateStepFailed } from "../progress.js";
import {
	appendRalphIterationRecord,
	buildRalphSystemMessage,
	createRalphState,
	deactivateRalphState,
	detectCompletionPromise,
	findInterruptedIteration,
	loadRalphState,
	readRalphIterationRecords,
	updateRalphIteration,
} from "../ralph-loop.js";
import { runRuntime } from "../runtimes/process-runner.js";
import { buildInterruptionNote, formatUsage } from "../runtimes/signals.js";
import type { StepDefinition, WorkflowProgress } from "../types.js";
import {
	type StepContext,
	StepExecutor,
	type StepResult,
	buildRuntimeLimits,
	buildTemplateContext,
	describeEndReason,
	isDeadlinePassed,
	resolveModel,
} from "./base.js";

/** An iteration that fails faster than this counts as a quick failure. */
const QUICK_FAILURE_MS = 60_000;

/** Stop the loop after this many quick failures in a row. */
const MAX_QUICK_FAILURES = 2;

export class RalphLoopStepExecutor extends StepExecutor {
	async execute(
		step: StepDefinition,
		progress: WorkflowProgress,
		context: StepContext,
		logger: WorkflowLogger,
		console: ConsoleOutput,
	): Promise<StepResult> {
		const promptTemplate = step.prompt ?? "";
		const templateContext = buildTemplateContext(context);

		let completionPromise = step.completionPromise ?? "COMPLETE";
		if (context.renderer.hasVariables(completionPromise)) {
			completionPromise = context.renderer.renderString(completionPromise, templateContext);
		}

		// Handle max_iterations which may be a template string or integer
		const maxIterationsRaw = step.maxIterations;
		let maxIterations: number;
		if (typeof maxIterationsRaw === "string" && context.renderer.hasVariables(maxIterationsRaw)) {
			maxIterations = Number.parseInt(
				context.renderer.renderString(maxIterationsRaw, templateContext),
				10,
			);
		} else {
			maxIterations = maxIterationsRaw ? Number.parseInt(String(maxIterationsRaw), 10) : 5;
		}

		const limits = buildRuntimeLimits(step, context, logger);
		const bypassPermissions =
			step.bypassPermissions ?? context.workflowSettings?.bypassPermissions ?? false;
		const allowedTools = context.workflowSettings?.requiredTools?.length
			? context.workflowSettings.requiredTools
			: null;

		// Always enable streaming when console is provided
		const printOutput = true;

		logger.info(step.name, `Starting Ralph loop (max ${maxIterations} iterations)`);
		console.info(`Ralph loop starting (max ${maxIterations} iterations)`);

		const allOutputs: string[] = [];

		const outputDir =
			context.outputDir ?? getOutputDir(progress.workflowId, context.config, context.repoRoot);

		// Check for existing ralph state to resume from
		const existingState = loadRalphState(progress.workflowId, step.name, outputDir);
		let startIteration: number;
		// A resumed iteration that a usage limit or the timeout cut off is told so
		let resumeNote = "";
		if (existingState?.active) {
			startIteration = existingState.iteration;
			logger.info(step.name, `Resuming Ralph loop from iteration ${startIteration}`);
			console.info(`Resuming Ralph loop from iteration ${startIteration}`);
			const interruption = findInterruptedIteration(
				readRalphIterationRecords(step.name, outputDir),
				startIteration,
			);
			if (interruption) {
				resumeNote = buildInterruptionNote(interruption.reason, interruption.stoppedAt, new Date());
			}
		} else {
			startIteration = 1;
		}

		// Error iterations in a row that each ended in under a minute
		let quickFailures = 0;

		const stopLoop = (errorMsg: string): StepResult => {
			// The ralph state stays active so `af resume` continues from this iteration
			logger.error(step.name, errorMsg);
			console.stepFailed(step.name, errorMsg);
			updateStepFailed(progress, step.name, errorMsg);
			progress.status = WORKFLOW_STATUS.FAILED;
			return { success: false, error: errorMsg, fullOutput: allOutputs.join("\n\n---\n\n") };
		};

		for (let iteration = startIteration; iteration <= maxIterations; iteration++) {
			if (isDeadlinePassed(context)) {
				return stopLoop(
					`Ralph loop stopped before iteration ${iteration}: workflow timeout reached (settings.timeout-minutes)`,
				);
			}

			logger.info(step.name, `Ralph loop iteration ${iteration}/${maxIterations}`);
			const iterationStartedAt = new Date().toISOString();

			// Render prompt with iteration context
			const iterationContext = {
				...templateContext,
				iteration,
				max_iterations: maxIterations,
			};
			let prompt: string;
			if (context.renderer.hasVariables(promptTemplate)) {
				prompt = context.renderer.renderString(promptTemplate, iterationContext);
			} else {
				prompt = promptTemplate;
			}

			// Create ralph state on first iteration
			if (iteration === startIteration && !existingState?.active) {
				createRalphState(
					progress.workflowId,
					step.name,
					prompt,
					maxIterations,
					completionPromise,
					outputDir,
				);
			}

			const systemMessage = buildRalphSystemMessage(iteration, maxIterations, completionPromise);
			const fullPrompt = `${iteration === startIteration ? resumeNote : ""}${systemMessage}${prompt}`;

			// Display iteration header BEFORE running runtime
			console.ralphIterationStart(step.name, iteration, maxIterations);

			const result = await runRuntime(context.runtimeAdapter, {
				prompt: fullPrompt,
				cwd: context.cwdOverride ?? context.repoRoot,
				model: resolveModel(context, step.model) ?? undefined,
				...limits,
				printOutput,
				skipPermissions: bypassPermissions,
				allowedTools,
				console,
				workflowId: context.workflowId,
				outputDir: context.outputDir,
				sandbox: getSandboxMode(context.config),
			});

			const reason = describeEndReason(result);
			const logContext = {
				endKind: result.endKind ?? null,
				durationMs: result.durationMs ?? null,
				usage: result.usage ?? null,
			};
			appendRalphIterationRecord(step.name, outputDir, {
				iteration,
				startedAt: iterationStartedAt,
				endedAt: new Date().toISOString(),
				durationMs: result.durationMs ?? null,
				endKind: result.endKind ?? (result.success ? "completed" : "error"),
				reason,
				usage: result.usage ?? null,
			});

			// A usage limit the runner could not wait out, or the workflow timeout:
			// stop without using up the remaining iterations.
			if (result.endKind === "usage-limit" || result.endKind === "workflow-timeout") {
				return stopLoop(`Ralph loop stopped at iteration ${iteration}: ${reason}`);
			}

			if (!result.success) {
				if (result.endKind === "timeout") {
					// The work so far is in the working tree: the next iteration picks it up
					quickFailures = 0;
					logger.warning(
						step.name,
						`Iteration ${iteration} ${reason}; the next iteration resumes the work (${formatUsage(result.usage)})`,
						logContext,
					);
					console.ralphIteration(step.name, iteration, maxIterations, `Ended: ${reason}`);
				} else {
					const quick = (result.durationMs ?? 0) < QUICK_FAILURE_MS;
					quickFailures = quick ? quickFailures + 1 : 0;
					logger.warning(step.name, `Iteration ${iteration} failed: ${reason}`, {
						...logContext,
						stderr: result.stderr,
					});
					console.ralphIteration(step.name, iteration, maxIterations, `Failed: ${reason}`);
					if (quickFailures >= MAX_QUICK_FAILURES) {
						return stopLoop(
							`Ralph loop stopped: ${quickFailures} iterations in a row failed in under a minute (last: ${reason})`,
						);
					}
				}
				if (iteration < maxIterations) {
					updateRalphIteration(progress.workflowId, step.name, outputDir);
					continue;
				}
				deactivateRalphState(progress.workflowId, step.name, outputDir);
				const errorMsg = `Ralph loop failed after ${maxIterations} iterations (last: ${reason})`;
				console.stepFailed(step.name, errorMsg);
				updateStepFailed(progress, step.name, errorMsg);
				progress.status = WORKFLOW_STATUS.FAILED;
				return { success: false, error: errorMsg };
			}

			quickFailures = 0;
			logger.info(
				step.name,
				`Iteration ${iteration} completed (${formatUsage(result.usage)})`,
				logContext,
			);
			allOutputs.push(result.stdout);

			// Print iteration summary
			const iterationSummary = extractSummary(result.stdout);
			console.ralphIteration(step.name, iteration, maxIterations, iterationSummary);

			const completionResult = detectCompletionPromise(result.stdout, completionPromise);

			// Check for failure signal first
			if (completionResult.isFailed) {
				const errorMsg = `Ralph loop failed: ${completionResult.failureReason}`;
				logger.error(step.name, errorMsg);
				deactivateRalphState(progress.workflowId, step.name, outputDir);
				const combinedOutput = allOutputs.join("\n\n---\n\n");
				console.stepFailed(step.name, errorMsg);
				updateStepFailed(progress, step.name, errorMsg);
				progress.status = WORKFLOW_STATUS.FAILED;
				return { success: false, error: errorMsg, fullOutput: combinedOutput };
			}

			if (completionResult.isComplete && completionResult.promiseMatched) {
				logger.info(step.name, `Ralph loop completed at iteration ${iteration}`);
				deactivateRalphState(progress.workflowId, step.name, outputDir);
				const combinedOutput = allOutputs.join("\n\n---\n\n");
				const outputSummary = `Completed in ${iteration} iterations`;
				updateStepCompleted(progress, step.name, outputSummary, combinedOutput);
				console.ralphComplete(step.name, iteration, maxIterations);
				return { success: true, outputSummary, fullOutput: combinedOutput };
			}

			if (iteration < maxIterations) {
				updateRalphIteration(progress.workflowId, step.name, outputDir);
			}
		}

		logger.warning(
			step.name,
			`Ralph loop reached max iterations (${maxIterations}) without completion`,
		);
		deactivateRalphState(progress.workflowId, step.name, outputDir);
		const combinedOutput = allOutputs.join("\n\n---\n\n");
		const outputSummary = `Max iterations (${maxIterations}) reached without completion promise`;
		updateStepCompleted(progress, step.name, outputSummary, combinedOutput);
		console.ralphMaxIterations(step.name, maxIterations);
		return { success: true, outputSummary, fullOutput: combinedOutput };
	}
}
