import { beforeEach, describe, expect, it, vi } from "vitest"
import type { AppHandle, ScheduledTask } from "../core/app-db"
import type { TaskDefinition } from "$lib/types/task"
import { syncScheduledTaskDefinitions, type CronTaskRegistry } from "./scheduler-sync"

const scheduleMock = vi.hoisted(() => vi.fn())

vi.mock("node-cron", () => ({
	default: {
		schedule: scheduleMock,
	},
}))

function cronTask() {
	return {
		stop: vi.fn(),
		destroy: vi.fn(),
	}
}

function appMock(existing: ScheduledTask[] = []): AppHandle {
	return {
		upsertScheduledTask: vi.fn(),
		listScheduledTasks: vi.fn(() => existing),
		setScheduledTaskEnabled: vi.fn(),
	} as unknown as AppHandle
}

function task(overrides: Partial<TaskDefinition> = {}): TaskDefinition {
	return {
		id: "research",
		name: "Research",
		enabled: true,
		schedule: null,
		steps: [],
		...overrides,
	}
}

beforeEach(() => {
	scheduleMock.mockReset()
	scheduleMock.mockImplementation(() => cronTask())
})

describe("scheduler definition sync", () => {
	it("registers cron and stale schedules from task definitions", () => {
		const app = appMock()
		const cronTasks: CronTaskRegistry = new Map()
		const enqueueScheduledCron = vi.fn()

		syncScheduledTaskDefinitions([
			task({
				schedule: "0 9 * * *",
				schedulePolicy: { staleAfterSeconds: 3600, runWhen: "idle", priority: 5 },
			}),
		], app, cronTasks, enqueueScheduledCron)

		expect(app.upsertScheduledTask).toHaveBeenCalledWith(expect.objectContaining({
			id: "task:research:cron",
			taskId: "research",
			trigger: { type: "cron", schedule: "0 9 * * *" },
			policy: { runWhen: "immediate", priority: 0, source: "task.schedule" },
		}))
		expect(app.upsertScheduledTask).toHaveBeenCalledWith(expect.objectContaining({
			id: "task:research:stale",
			taskId: "research",
			trigger: { type: "stale_after", seconds: 3600 },
			policy: { runWhen: "idle", priority: 5, source: "task.schedulePolicy" },
		}))
		expect(scheduleMock).toHaveBeenCalledWith("0 9 * * *", expect.any(Function))

		const onTick = scheduleMock.mock.calls[0]?.[1] as () => void
		onTick()
		expect(enqueueScheduledCron).toHaveBeenCalledWith("research")
		expect(cronTasks.get("task:research")).toMatchObject({
			schedule: "0 9 * * *",
			scheduleId: "task:research:cron",
		})
	})

	it("replaces changed cron registrations and disables removed schedule rows", () => {
		const existingCron = cronTask()
		const existingStale: ScheduledTask = {
			id: "task:old:stale",
			taskId: "old",
			runAsUserId: "user-1",
			trigger: { type: "stale_after", seconds: 3600 },
			policy: { runWhen: "idle" },
			enabled: true,
			createdAt: 1000,
			updatedAt: 1000,
		}
		const app = appMock([existingStale])
		const cronTasks: CronTaskRegistry = new Map([
			["task:research", { task: existingCron, schedule: "0 8 * * *", scheduleId: "task:research:cron" }],
			["task:old", { task: cronTask(), schedule: "0 7 * * *", scheduleId: "task:old:cron" }],
		])

		syncScheduledTaskDefinitions([
			task({ schedule: "0 9 * * *" }),
		], app, cronTasks, vi.fn())

		expect(existingCron.stop).toHaveBeenCalledTimes(1)
		expect(existingCron.destroy).toHaveBeenCalledTimes(1)
		expect(scheduleMock).toHaveBeenCalledWith("0 9 * * *", expect.any(Function))
		expect(cronTasks.has("task:old")).toBe(false)
		expect(app.setScheduledTaskEnabled).toHaveBeenCalledWith("task:old:stale", false)
	})

	it("disables retired pipeline schedule rows", () => {
		const retiredPipeline: ScheduledTask = {
			id: "pipeline:research:cron",
			taskId: "research",
			runAsUserId: "user-1",
			trigger: { type: "cron", schedule: "0 9 * * *" },
			policy: { runWhen: "immediate" },
			enabled: true,
			createdAt: 1000,
			updatedAt: 1000,
		}
		const app = appMock([retiredPipeline])

		syncScheduledTaskDefinitions([
			task({ schedule: "0 9 * * *" }),
		], app, new Map(), vi.fn())

		expect(app.upsertScheduledTask).toHaveBeenCalledWith(expect.objectContaining({
			id: "task:research:cron",
			taskId: "research",
		}))
		expect(app.setScheduledTaskEnabled).toHaveBeenCalledWith("pipeline:research:cron", false)
	})
})
