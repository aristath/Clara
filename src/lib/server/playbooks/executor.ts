import { interpretationCall } from "./interpretation-engine.ts"
import { assertInnerPlaybookAllowed } from "../inner-voice/playbook-policy"
import {
	executeExecutionTarget,
	type ExecutionEvent,
	type ExecutionOptions,
	type ExecutionTarget,
	type PlaybookExecutionResumeState,
} from "./execution-engine"
import type { Settings } from "$lib/types/settings"
import type { PlaybookDefinition } from "$lib/types/playbook"

export function playbookToExecutionTarget(playbook: PlaybookDefinition): ExecutionTarget {
	return interpretationCall("target", [playbook])
}

export async function* executePlaybook(
	playbook: PlaybookDefinition,
	settings: Settings,
	signal?: AbortSignal,
	initialOutputs?: Record<string, string>,
	reasoningEffort?: string | null,
	resume?: PlaybookExecutionResumeState,
	options?: ExecutionOptions,
): AsyncGenerator<ExecutionEvent> {
	assertInnerPlaybookAllowed(playbook, options?.toolPermissionScope)
	yield* executeExecutionTarget(
		playbookToExecutionTarget(playbook),
		settings,
		signal,
		initialOutputs,
		reasoningEffort,
		resume,
		options,
	)
}
