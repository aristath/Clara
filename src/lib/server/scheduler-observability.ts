import { getAppHandle, type AppHandle, type ScheduledTask, type ScheduledTaskState, type WorkItem } from "./app-db"
import { isRuntimeIdle, listRuntimeWork } from "./runtime-busy"
import { readSchedulerRuntimeState } from "./scheduler"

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
	runtime: {
		idle: boolean
		active: ReturnType<typeof listRuntimeWork>
	}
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

export function readSchedulerSnapshot(handle: AppHandle = getAppHandle(), now = Date.now()): SchedulerSnapshot {
	const tasks = handle.listScheduledTasks().map((task) => {
		const state = handle.getScheduledTaskState(task.id)
		return {
			...task,
			state,
			nextEligibleInMs: state?.nextEligibleAt === null || state?.nextEligibleAt === undefined
				? null
				: state.nextEligibleAt - now,
		}
	})
	const queue = handle.listWorkItems()
		.slice(-100)
		.reverse()
		.map((item) => ({
			...item,
			ageMs: now - item.createdAt,
			eligibleInMs: item.eligibleAt - now,
		}))
	const queuedWork = queue.filter((item) => item.status === "queued").length
	const runningWork = queue.filter((item) => item.status === "claimed" || item.status === "running").length
	return {
		now,
		scheduler: readSchedulerRuntimeState(),
		runtime: {
			idle: isRuntimeIdle(),
			active: listRuntimeWork(),
		},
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
