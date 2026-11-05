import { normalizePlaybookInputs } from "@clara/shared"
import type {
	WorkItem,
	WorkItemInput,
	WorkQueueStatus,
	PlaybookRun,
	PlaybookRunInput,
	PlaybookRunPatch,
	PlaybookRunStep,
	PlaybookRunStepInput,
	PlaybookRunEvent,
	WorkItemCompletion,
} from "../../core/app-store/types"
import type { PlaybookFiles } from "./files"

// JSON omits undefined properties; these fields explicitly clear in the TS API.
function cleared(input: object, fields: string[]): Record<string, unknown> {
	const result: Record<string, unknown> = { ...input }
	for (const field of fields) if (Object.hasOwn(result, field) && result[field] === undefined) result[field] = null
	return result
}

// JSON turns non-finite numbers into null; retain their meaning as numeric text.
function wireNumber(value: number | undefined): number | string | undefined {
	return typeof value === "number" && !Number.isFinite(value) ? String(value) : value
}

export function buildPlaybookFileStore(files: PlaybookFiles) {
	const call = <T>(op: string, args: unknown[] = []): T => files.call(op, args)
	const change = <T>(op: string, args: unknown[]): T => files.atomic(() => call<T>(op, args))
	const normalize = <T extends { inputs?: unknown }>(input: T): T => ({
		...input,
		inputs: normalizePlaybookInputs(input.inputs),
	})
	return {
		prepareNestedExecution: (
			input: PlaybookRunInput & {
				parentRunId: string
				callId: string
				permissionScope?: { profile: string; sessionId?: string }
				toolJobId?: string
			},
			now = Date.now(),
		): { output?: string } => change("prepareNestedExecution", [normalize(input), now]),
		claimQueuedExecution: (now = Date.now()): { item?: WorkItem | null; busy?: boolean } =>
			change("claimQueuedExecution", [now]),
		prepareQueuedExecution: (
			id: string,
			definition: { id: string; name: string; hash?: string } | null,
			model: string,
			now = Date.now(),
		): { run?: PlaybookRun; error?: string } => change("prepareQueuedExecution", [id, definition, model, now]),
		finishQueuedExecution: (
			id: string,
			status: "done" | "error" | "cancelled",
			now = Date.now(),
		): WorkItem | null => change("finishQueuedExecution", [id, status, now]),
		prepareExecutionResume: (
			runId: string,
			metadata: Record<string, unknown>,
			checkpointDirectory?: string,
		): { outputs: Record<string, string>; interrupted: string[] } | null =>
			call("prepareExecutionResume", [runId, metadata, checkpointDirectory]),
		recordExecutionEvent: (
			runId: string,
			event: unknown,
			metadata: Record<string, unknown>,
			reasoningEffort: string | null,
			interrupted: boolean,
			now = Date.now(),
		): string | null => change("recordExecutionEvent", [runId, event, metadata, reasoningEffort, interrupted, now]),
		withPlaybookTransaction: <T>(fn: () => T): T => files.atomic(fn),
		hasRunningWorkItems: (): boolean => call("hasRunningWorkItems"),
		enqueueWorkItem: (input: WorkItemInput, now = Date.now()): WorkItem =>
			change("enqueueWorkItem", [normalize(input), now]),
		claimNextWorkItem: (now = Date.now()): WorkItem | null => change("claimNextWorkItem", [now]),
		getWorkItem: (id: string): WorkItem | null => call("getWorkItem", [id]),
		getActiveWorkItemForSchedule: (id: string): WorkItem | null => call("getActiveWorkItemForSchedule", [id]),
		getActiveWorkItemForPlaybook: (id: string): WorkItem | null => call("getActiveWorkItemForPlaybook", [id]),
		getActiveWorkItemByDedupeKey: (id: string): WorkItem | null => call("getActiveWorkItemByDedupeKey", [id]),
		listRunningWorkItems: (): WorkItem[] => call("listRunningWorkItems"),
		markWorkItemRunning: (id: string, now = Date.now()): WorkItem | null =>
			change("markWorkItemRunning", [id, now]),
		finishWorkItem: (
			id: string,
			status: Extract<WorkQueueStatus, "done" | "error" | "cancelled">,
			error: string | null = null,
			now = Date.now(),
		): WorkItem | null => change("finishWorkItem", [id, status, error, now]),
		recoverInterruptedWorkItems: (now = Date.now()): WorkItemCompletion[] =>
			change("recoverInterruptedWorkItems", [now]),
		listWorkItems: (): WorkItem[] => call("listWorkItems"),
		createPlaybookRun: (input: PlaybookRunInput, now = Date.now()): PlaybookRun =>
			change("createPlaybookRun", [normalize(input), now]),
		getPlaybookRun: (id: string): PlaybookRun | null => call("getPlaybookRun", [id]),
		updatePlaybookRun: (id: string, patch: PlaybookRunPatch, now = Date.now()): PlaybookRun | null =>
			change("updatePlaybookRun", [id, cleared(patch, ["title", "reasoningEffort"]), now]),
		listPlaybookRuns: (limit = 50): PlaybookRun[] => call("listPlaybookRuns", [wireNumber(limit)]),
		listActivePlaybookRuns: (): PlaybookRun[] => call("listActivePlaybookRuns"),
		recoverInterruptedPlaybookRuns: (now = Date.now()): PlaybookRun[] =>
			call("recoverInterruptedPlaybookRuns", [now]),
		upsertPlaybookRunStep: (input: PlaybookRunStepInput, now = Date.now()): PlaybookRunStep =>
			change("upsertPlaybookRunStep", [
				cleared(input, [
					"timeoutSeconds",
					"requiresLlm",
					"waitedForIdle",
					"idempotencyKey",
					"error",
					"startedAt",
					"completedAt",
				]),
				now,
			]),
		getPlaybookRunStep: (runId: string, stepId: string): PlaybookRunStep | null =>
			call("getPlaybookRunStep", [runId, stepId]),
		listPlaybookRunSteps: (runId: string): PlaybookRunStep[] => call("listPlaybookRunSteps", [runId]),
		appendPlaybookRunEvent: (
			runId: string,
			eventType: string,
			payload: unknown,
			stepId: string | null = null,
			now = Date.now(),
		): void => {
			change("appendPlaybookRunEvent", [runId, eventType, payload, stepId, now])
		},
		listPlaybookRunEvents: (runId: string, limit = 500, afterId?: number): PlaybookRunEvent[] =>
			call("listPlaybookRunEvents", [runId, wireNumber(limit), wireNumber(afterId)]),
		getPlaybookStepOutput: (runId: string, stepId: string): string | null =>
			call("getPlaybookStepOutput", [runId, stepId]),
		getPlaybookRunOutput: (runId: string): { stepId: string | null; label: string | null; output: string } | null =>
			call("getPlaybookRunOutput", [runId]),
		close: () => files.close(),
	}
}
