import { getAppHandle, type AppHandle, type WorkItem } from "../core/app-store"
import { resolveReasoningEffort } from "@clara/shared"
import { loadSettings } from "../core/settings"
import { runWithUserContext } from "../core/users"
import { GLOBAL_PLAYBOOK_USER_ID } from "../core/paths"
import { normalizePlaybookInputs } from "./input-values"
import type { PlaybookInputs } from "@clara/shared"
import { getPlaybookByName } from "../playbooks/definitions"
import { persistPlaybookChange } from "./runtime-files/files"

function playbookQueueScheduleId(playbookId: string): string {
	return `playbook:${playbookId}:queue`
}

function manualPlaybookScheduleId(playbookId: string): string {
	return `playbook:${playbookId}:manual`
}

export function isPlaybookQueueScheduleId(scheduleId: string): boolean {
	return scheduleId.startsWith("playbook:") && scheduleId.endsWith(":queue")
}

export function isManualPlaybookScheduleId(scheduleId: string): boolean {
	return scheduleId.startsWith("playbook:") && scheduleId.endsWith(":manual")
}

export interface EnqueuePlaybookInput {
	playbook: string
	inputs?: PlaybookInputs
	title?: string | null
	dedupeKey?: string | null
	priority?: number
	runAsUserId?: string
	reasoningEffort?: string
}

export interface EnqueueManualPlaybookInput {
	id: string
	playbookId: string
	playbookName: string
	runAsUserId: string
	inputs?: PlaybookInputs
	priority?: number
	reasoningEffort?: string | null
}

export function enqueueManualPlaybookRun(
	input: EnqueueManualPlaybookInput,
	now = Date.now(),
	app: AppHandle = getAppHandle(),
): WorkItem {
	const scheduleId = manualPlaybookScheduleId(input.playbookId)
	const item = app.enqueueWorkItem(
		{
			id: input.id,
			scheduleId,
			playbookId: input.playbookId,
			runAsUserId: input.runAsUserId,
			title: input.playbookName,
			inputs: normalizePlaybookInputs(input.inputs),
			priority: input.priority,
			eligibleAt: now,
			reasoningEffort: input.reasoningEffort,
		},
		now,
	)
	return item
}

export async function enqueuePlaybookRun(
	input: EnqueuePlaybookInput,
	now = Date.now(),
	app: AppHandle = getAppHandle(),
): Promise<WorkItem> {
	const playbook = getPlaybookByName(input.playbook)
	if (!playbook) throw new Error(`Playbook "${input.playbook}" not found`)
	const runAsUserId = input.runAsUserId ?? GLOBAL_PLAYBOOK_USER_ID
	const scheduleId = playbookQueueScheduleId(playbook.id)
	const settings = await runWithUserContext(runAsUserId, () => loadSettings())
	const reasoningEffort = resolveReasoningEffort(settings, input.reasoningEffort) ?? null
	return persistPlaybookChange(() =>
		app.enqueueWorkItem(
			{
				scheduleId,
				playbookId: playbook.id,
				runAsUserId,
				title: input.title ?? playbook.name,
				inputs: normalizePlaybookInputs(input.inputs),
				dedupeKey: input.dedupeKey,
				reasoningEffort,
				priority: input.priority,
				eligibleAt: now,
			},
			now,
		),
	)
}
