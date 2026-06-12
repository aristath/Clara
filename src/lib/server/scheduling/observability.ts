import {
	getAppHandle,
	type AppHandle,
	type ScheduledTask,
	type ScheduledTaskState,
	type WorkItem,
} from "../core/app-db"
import { readAgentBusyState } from "../core/agent-busy"
import { readSchedulerRuntimeState } from "./scheduler"
import { isScheduleId } from "./scheduler-policy"

export interface ObservableScheduledTask extends ScheduledTask {
	state: ScheduledTaskState | null
	nextEligibleInMs: number | null
}

export interface ObservableWorkItem extends WorkItem {
	ageMs: number
	eligibleInMs: number
}

export interface SchedulerSnapshot {
	now: number
	scheduler: ReturnType<typeof readSchedulerRuntimeState>
	agent: ReturnType<typeof readAgentBusyState>
	summary: {
		tasks: number
		enabledTasks: number
		queuedWork: number
		runningWork: number
		activeWork: number
		disabledTasks: number
	}
	tasks: ObservableScheduledTask[]
	queue: ObservableWorkItem[]
}

function isVisibleSchedule(task: ScheduledTask): boolean {
	if (!isScheduleId(task.id)) return false
	if (typeof task.trigger !== "object" || task.trigger === null || !("type" in task.trigger)) return false
	const trigger = task.trigger as { type?: unknown }
	return trigger.type === "cron" || trigger.type === "stale_after"
}

export function readSchedulerSnapshot(handle: AppHandle = getAppHandle(), now = Date.now()): SchedulerSnapshot {
	const tasks = handle
		.listScheduledTasks()
		.filter(isVisibleSchedule)
		.map((task) => {
			const state = handle.getScheduledTaskState(task.id)
			return {
				...task,
				state,
				nextEligibleInMs:
					state?.nextEligibleAt === null || state?.nextEligibleAt === undefined
						? null
						: state.nextEligibleAt - now,
			}
		})
	const allWorkItems = handle.listWorkItems()
	const queue = allWorkItems
		.slice(-100)
		.reverse()
		.map((item) => ({
			...item,
			ageMs: now - item.createdAt,
			eligibleInMs: item.eligibleAt - now,
		}))
	const queuedWork = allWorkItems.filter((item) => item.status === "queued").length
	const runningWork = allWorkItems.filter((item) => item.status === "claimed" || item.status === "running").length
	return {
		now,
		scheduler: readSchedulerRuntimeState(),
		agent: readAgentBusyState({ now }),
		summary: {
			tasks: tasks.length,
			enabledTasks: tasks.filter((task) => task.enabled).length,
			queuedWork,
			runningWork,
			activeWork: queuedWork + runningWork,
			disabledTasks: tasks.filter((task) => !task.enabled || task.state?.status === "disabled").length,
		},
		tasks,
		queue,
	}
}
