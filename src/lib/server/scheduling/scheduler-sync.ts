import cron from "node-cron"
import type { AppHandle } from "../core/app-db"
import { DEFAULT_USER_ID } from "../core/users"
import type { TaskDefinition } from "$lib/types/task"
import {
	cronTaskPolicy,
	cronTaskTrigger,
	isRetiredPipelineScheduleId,
	isScheduleId,
	scheduleId,
	scheduleRunKey,
	staleAfterSeconds,
	staleTaskPolicy,
	staleTaskTrigger,
} from "./scheduler-policy"

interface CronRegistration {
	stop(): void
	destroy(): void
}

export interface CronTaskEntry {
	task: CronRegistration
	schedule: string
	scheduleId: string
}

export type CronTaskRegistry = Map<string, CronTaskEntry>

export function syncScheduledTaskDefinitions(
	definitions: TaskDefinition[],
	app: AppHandle,
	cronTasks: CronTaskRegistry,
	enqueueScheduledCron: (taskId: string) => void,
) {
	const activeCronKeys = new Set<string>()
	const activeTaskIds = new Set<string>()

	for (const definition of definitions) {
		syncDefinition(definition, app, cronTasks, activeCronKeys, activeTaskIds, enqueueScheduledCron)
	}

	for (const [runKey, entry] of cronTasks.entries()) {
		if (activeCronKeys.has(runKey)) continue
		entry.task.stop()
		entry.task.destroy()
		cronTasks.delete(runKey)
	}

	for (const task of app.listScheduledTasks()) {
		if (isRetiredPipelineScheduleId(task.id)) {
			app.setScheduledTaskEnabled(task.id, false)
			continue
		}
		if (!isScheduleId(task.id) || activeTaskIds.has(task.id)) continue
		app.setScheduledTaskEnabled(task.id, false)
	}
}

function syncDefinition(
	definition: TaskDefinition,
	app: AppHandle,
	cronTasks: CronTaskRegistry,
	activeCronKeys: Set<string>,
	activeTaskIds: Set<string>,
	enqueueScheduledCron: (taskId: string) => void,
) {
	const runKey = scheduleRunKey(definition.id)
	if (!definition.enabled) {
		stopCronTask(cronTasks, runKey)
		return
	}

	if (definition.schedule) {
		activeCronKeys.add(runKey)
		const cronScheduleId = scheduleId(definition.id, "cron")
		activeTaskIds.add(cronScheduleId)

		app.upsertScheduledTask({
			id: cronScheduleId,
			taskId: definition.id,
			runAsUserId: DEFAULT_USER_ID,
			trigger: cronTaskTrigger(definition.schedule),
			policy: cronTaskPolicy(),
			enabled: true,
		})

		syncCronTask(cronTasks, runKey, cronScheduleId, definition.schedule, () => enqueueScheduledCron(definition.id))
	} else {
		stopCronTask(cronTasks, runKey)
	}

	if (staleAfterSeconds(definition) > 0) {
		const staleScheduleId = scheduleId(definition.id, "stale")
		activeTaskIds.add(staleScheduleId)
		app.upsertScheduledTask({
			id: staleScheduleId,
			taskId: definition.id,
			runAsUserId: DEFAULT_USER_ID,
			trigger: staleTaskTrigger(definition.schedulePolicy ?? {}),
			policy: staleTaskPolicy(definition.schedulePolicy ?? {}),
			enabled: true,
		})
	}
}

function syncCronTask(
	cronTasks: CronTaskRegistry,
	runKey: string,
	scheduleId: string,
	schedule: string,
	onTick: () => void,
) {
	const existing = cronTasks.get(runKey)
	if (existing?.schedule === schedule) return
	if (existing) {
		existing.task.stop()
		existing.task.destroy()
	}
	const task = cron.schedule(schedule, onTick)
	cronTasks.set(runKey, { task, schedule, scheduleId })
}

function stopCronTask(cronTasks: CronTaskRegistry, runKey: string) {
	const existing = cronTasks.get(runKey)
	if (!existing) return
	existing.task.stop()
	existing.task.destroy()
	cronTasks.delete(runKey)
}
