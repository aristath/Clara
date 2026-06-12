import { describe, expect, it, vi } from "vitest"
import type { AppHandle, ScheduledTask, ScheduledTaskState, WorkItem } from "../core/app-db"
import { markScheduleFinished, recoverInterruptedRuntimeWork } from "./scheduler-state"

function appMock(overrides: Partial<AppHandle> = {}): AppHandle {
	return {
		getScheduledTask: vi.fn(),
		getScheduledTaskState: vi.fn(),
		getActiveWorkItemForSchedule: vi.fn(),
		updateScheduledTaskState: vi.fn(),
		recoverInterruptedWorkItems: vi.fn(() => []),
		recoverInterruptedTaskRuns: vi.fn(),
		...overrides,
	} as unknown as AppHandle
}

function staleSchedule(seconds: number): ScheduledTask {
	return {
		id: "task:research:stale",
		taskId: "research",
		runAsUserId: "user-1",
		trigger: { type: "stale_after", seconds },
		policy: { runWhen: "idle" },
		enabled: true,
		createdAt: 1000,
		updatedAt: 1000,
	}
}

function scheduleState(consecutiveFailures: number): ScheduledTaskState {
	return {
		scheduleId: "task:research:stale",
		status: "idle",
		lastStartedAt: null,
		lastFinishedAt: null,
		lastSuccessAt: null,
		nextEligibleAt: null,
		consecutiveFailures,
		lastError: null,
		updatedAt: 1000,
	}
}

function workItem(overrides: Partial<WorkItem> = {}): WorkItem {
	return {
		id: "work-1",
		scheduleId: "task:research:stale",
		taskId: "research",
		runAsUserId: "user-1",
		title: null,
		inputs: {},
		dedupeKey: null,
		priority: 0,
		runMode: "balanced",
		status: "queued",
		eligibleAt: 1000,
		claimedAt: null,
		startedAt: null,
		finishedAt: null,
		error: null,
		createdAt: 1000,
		updatedAt: 1000,
		...overrides,
	}
}

describe("scheduler state transitions", () => {
	it("records successful stale schedules as idle and schedules the next eligibility time", () => {
		const app = appMock({
			getScheduledTask: vi.fn(() => staleSchedule(3600)),
			getScheduledTaskState: vi.fn(() => scheduleState(4)),
			getActiveWorkItemForSchedule: vi.fn(() => null),
		})

		markScheduleFinished(app, "task:research:stale", "done", null, 10_000)

		expect(app.updateScheduledTaskState).toHaveBeenCalledWith(
			"task:research:stale",
			{
				status: "idle",
				lastFinishedAt: 10_000,
				lastSuccessAt: 10_000,
				consecutiveFailures: 0,
				lastError: null,
				nextEligibleAt: 3_610_000,
			},
			10_000,
		)
	})

	it("backs off failed stale schedules without overwriting an active queued marker", () => {
		const app = appMock({
			getScheduledTask: vi.fn(() => staleSchedule(3600)),
			getScheduledTaskState: vi.fn(() => scheduleState(2)),
			getActiveWorkItemForSchedule: vi.fn(() => workItem({ status: "queued" })),
		})

		markScheduleFinished(app, "task:research:stale", "error", "failed", 10_000)

		expect(app.updateScheduledTaskState).toHaveBeenCalledWith(
			"task:research:stale",
			{
				status: "queued",
				lastFinishedAt: 10_000,
				consecutiveFailures: 3,
				lastError: "failed",
				nextEligibleAt: 250_000,
			},
			10_000,
		)
	})

	it("records cancelled stale schedules without incrementing failures and defers the next stale check", () => {
		const app = appMock({
			getScheduledTask: vi.fn(() => staleSchedule(3600)),
			getScheduledTaskState: vi.fn(() => scheduleState(2)),
			getActiveWorkItemForSchedule: vi.fn(() => null),
		})

		markScheduleFinished(app, "task:research:stale", "cancelled", "cancelled", 10_000)

		expect(app.updateScheduledTaskState).toHaveBeenCalledWith(
			"task:research:stale",
			{
				status: "idle",
				lastFinishedAt: 10_000,
				consecutiveFailures: 2,
				lastError: "cancelled",
				nextEligibleAt: 3_610_000,
			},
			10_000,
		)
	})

	it("marks interrupted work items queued during startup recovery", () => {
		const app = appMock({
			getScheduledTask: vi.fn(() => null),
			getScheduledTaskState: vi.fn(() => scheduleState(0)),
			getActiveWorkItemForSchedule: vi.fn(() => null),
			recoverInterruptedWorkItems: vi.fn(() => [workItem({ scheduleId: "task:research:cron" })]),
			recoverInterruptedTaskRuns: vi.fn(),
		})

		recoverInterruptedRuntimeWork(app)

		expect(app.updateScheduledTaskState).toHaveBeenCalledWith(
			"task:research:cron",
			expect.objectContaining({
				status: "queued",
				lastError: "Process restarted before this task work finished; queued to resume",
			}),
			expect.any(Number),
		)
		expect(app.recoverInterruptedTaskRuns).toHaveBeenCalledWith(expect.any(Number))
	})
})
