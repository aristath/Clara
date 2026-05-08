import type { ScheduledTask as AppScheduledTask } from "../core/app-db"
import type { TaskDefinition, TaskSchedulePolicy } from "$lib/types/task"

export type SchedulePolicy = TaskSchedulePolicy
export type ScheduleTrigger = "cron" | "stale"

export interface ScheduledRunnable {
	id: string
	name: string
	task: TaskDefinition
	schedule: string | null
	schedulePolicy?: SchedulePolicy
	enabled: boolean
}

export function scheduleRunKey(id: string): string {
	return `task:${id}`
}

export function scheduleId(id: string, trigger: ScheduleTrigger): string {
	return `task:${id}:${trigger}`
}

export function parseScheduleId(scheduleId: string): { trigger: ScheduleTrigger } | null {
	if (scheduleId.startsWith("task:") && scheduleId.endsWith(":cron")) return { trigger: "cron" }
	if (scheduleId.startsWith("task:") && scheduleId.endsWith(":stale")) return { trigger: "stale" }
	return null
}

export function isScheduleId(scheduleId: string): boolean {
	return parseScheduleId(scheduleId) !== null
}

export function isRetiredPipelineScheduleId(scheduleId: string): boolean {
	return scheduleId.startsWith("pipeline:") && (scheduleId.endsWith(":cron") || scheduleId.endsWith(":stale"))
}

export function cronTaskPolicy() {
	return { runWhen: "immediate", priority: 0, source: "task.schedule" }
}

export function cronTaskTrigger(schedule: string) {
	return { type: "cron", schedule }
}

export function staleTaskPolicy(policy: SchedulePolicy) {
	return {
		runWhen: policy.runWhen ?? "idle",
		priority: policy.priority ?? 0,
		source: "task.schedulePolicy",
	}
}

export function staleTaskTrigger(policy: SchedulePolicy) {
	return { type: "stale_after", seconds: policy.staleAfterSeconds ?? 0 }
}

export function staleAfterSeconds(definition: Pick<TaskDefinition, "schedulePolicy">): number {
	return definition.schedulePolicy?.staleAfterSeconds ?? 0
}

export function taskPriority(task: AppScheduledTask): number {
	if (typeof task.policy === "object" && task.policy && "priority" in task.policy && typeof task.policy.priority === "number") {
		return task.policy.priority
	}
	return 0
}

export function taskRunWhen(task: AppScheduledTask): "idle" | "immediate" {
	if (typeof task.policy === "object" && task.policy && "runWhen" in task.policy && task.policy.runWhen === "immediate") {
		return "immediate"
	}
	return "idle"
}

export function taskStaleAfterSeconds(task: AppScheduledTask): number {
	if (typeof task.trigger === "object" && task.trigger && "type" in task.trigger && task.trigger.type === "stale_after") {
		const seconds = "seconds" in task.trigger ? task.trigger.seconds : 0
		return typeof seconds === "number" && Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0
	}
	return 0
}

export function taskToScheduledRunnable(task: TaskDefinition): ScheduledRunnable {
	return {
		id: task.id,
		name: task.name,
		task,
		schedule: task.schedule,
		schedulePolicy: task.schedulePolicy,
		enabled: task.enabled,
	}
}

export function isScheduledRunnableScheduleStillEnabled(runnable: ScheduledRunnable | null, scheduleId: string): runnable is ScheduledRunnable {
	if (!runnable?.enabled) return false
	const parsed = parseScheduleId(scheduleId)
	if (!parsed) return false
	if (parsed.trigger === "cron") return Boolean(runnable.schedule)
	if (parsed.trigger === "stale") return staleAfterSeconds(runnable) > 0
	return false
}
