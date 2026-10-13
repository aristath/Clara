import { getAppHandle, type AppHandle, type WorkItem, type WorkItemRunMode } from "../core/app-db"
import { GLOBAL_PLAYBOOK_USER_ID } from "../core/paths"
import { getPlaybookByName } from "../playbooks/definitions"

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
	inputs?: Record<string, string>
	title?: string | null
	dedupeKey?: string | null
	priority?: number
	runAsUserId?: string
}

export interface EnqueueManualPlaybookInput {
	id: string
	playbookId: string
	playbookName: string
	runAsUserId: string
	inputs?: Record<string, string>
	priority?: number
	runMode?: WorkItemRunMode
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
			inputs: input.inputs,
			priority: input.priority,
			eligibleAt: now,
			runMode: input.runMode,
		},
		now,
	)
	return item
}

export function enqueuePlaybookRun(
	input: EnqueuePlaybookInput,
	now = Date.now(),
	app: AppHandle = getAppHandle(),
): Promise<WorkItem> {
	const playbook = getPlaybookByName(input.playbook)
	if (!playbook) throw new Error(`Playbook "${input.playbook}" not found`)
	const runAsUserId = input.runAsUserId ?? GLOBAL_PLAYBOOK_USER_ID
	const scheduleId = playbookQueueScheduleId(playbook.id)
	const item = app.enqueueWorkItem(
		{
			scheduleId,
			playbookId: playbook.id,
			runAsUserId,
			title: input.title ?? playbook.name,
			inputs: input.inputs,
			dedupeKey: input.dedupeKey,
			priority: input.priority,
			eligibleAt: now,
		},
		now,
	)
	return Promise.resolve(item)
}
