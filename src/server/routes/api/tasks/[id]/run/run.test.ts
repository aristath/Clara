import { describe, expect, it, vi, afterEach } from "vitest"
import type { EnqueueManualTaskInput } from "$lib/server/scheduling/queue"

async function loadRoute() {
	vi.resetModules()
	const createTaskRun = vi.fn()
	const enqueueManualTaskRun = vi.fn((input: EnqueueManualTaskInput) => ({
		id: input.id,
		taskId: input.taskId,
		scheduleId: `task:${input.taskId}:manual`,
		status: "queued",
	}))
	const getActiveWorkItemForTask = vi.fn((): unknown => null)
	const finishWorkItem = vi.fn(() => ({ id: "work", status: "cancelled" }))
	const updateTaskRun = vi.fn()
	const runWithUserContext = vi.fn((_userId: string, fn: () => unknown) => fn())
	vi.doMock("$lib/server/scheduling/scheduler", () => ({
		ensureSchedulerStarted: vi.fn(() => Promise.resolve()),
		wakeScheduler: vi.fn(),
	}))
	vi.doMock("$lib/server/core/users", () => ({
		DEFAULT_USER_ID: "user-1",
		runWithUserContext,
	}))
	vi.doMock("$lib/server/tasks/definitions", () => ({
		getTask: vi.fn(() => ({
			id: "daily-research",
			name: "Daily Research",
			enabled: true,
			schedule: null,
			steps: [],
		})),
		lintTask: vi.fn(() => ({ ok: true, errors: [], warnings: [] })),
	}))
	vi.doMock("$lib/server/core/settings", () => ({
		loadSettings: vi.fn(() => Promise.resolve({ defaultModel: "test-model" })),
	}))
	vi.doMock("$lib/server/scheduling/queue", () => ({
		enqueueManualTaskRun,
	}))
	vi.doMock("$lib/server/core/app-db", () => ({
		getAppHandle: () => ({
			db: { transaction: (fn: () => unknown) => fn },
			createTaskRun,
			getActiveWorkItemForTask,
			finishWorkItem,
			updateTaskRun,
		}),
	}))
	const guard = await import("$lib/server/scheduling/run-guard")
	const route = await import("./route")
	return {
		route,
		guard,
		createTaskRun,
		enqueueManualTaskRun,
		getActiveWorkItemForTask,
		finishWorkItem,
		updateTaskRun,
		runWithUserContext,
	}
}

afterEach(() => {
	vi.resetModules()
	vi.doUnmock("$lib/server/scheduling/scheduler")
	vi.doUnmock("$lib/server/core/users")
	vi.doUnmock("$lib/server/tasks/definitions")
	vi.doUnmock("$lib/server/core/settings")
	vi.doUnmock("$lib/server/scheduling/queue")
	vi.doUnmock("$lib/server/core/app-db")
})

describe("/api/tasks/[id]/run", () => {
	it("creates an app-level durable task run for a manual run", async () => {
		const { route, createTaskRun, enqueueManualTaskRun, runWithUserContext } = await loadRoute()

		const response = await route.POST({
			params: { id: "daily-research" },
			locals: { userId: "user-2" },
			request: new Request("http://test/api/tasks/daily-research/run", {
				method: "POST",
				body: JSON.stringify({ inputs: { symbol: "EXAMPLE.US" }, mode: "deep" }),
				headers: { "content-type": "application/json" },
			}),
		} as unknown as Parameters<typeof route.POST>[0])

		expect(response.headers.get("X-Task-Run-Id")).toEqual(expect.any(String))
		expect(createTaskRun).toHaveBeenCalledWith(
			expect.objectContaining({
				id: expect.any(String) as unknown as string,
				taskId: "daily-research",
				taskHash: expect.stringMatching(/^sha256:/) as unknown as string,
				mode: "manual",
				triggeringUserId: "user-2",
				runAsUserId: "clara",
				title: "Daily Research",
				status: "queued",
				inputs: { symbol: "EXAMPLE.US" },
				workItemId: expect.any(String) as unknown as string,
			}),
			expect.any(Number),
		)
		expect(enqueueManualTaskRun).toHaveBeenCalledWith(
			expect.objectContaining({
				id: expect.any(String) as unknown as string,
				taskId: "daily-research",
				taskName: "Daily Research",
				runAsUserId: "clara",
				inputs: { symbol: "EXAMPLE.US" },
				runMode: "deep",
			}),
			expect.any(Number),
			expect.any(Object),
		)
		expect(runWithUserContext).toHaveBeenCalledWith("clara", expect.any(Function))
	})

	it("rejects a manual run when the same task is already active", async () => {
		const { route, guard } = await loadRoute()
		const release = guard.acquireTaskRun("daily-research", {
			source: "scheduled",
			runId: "scheduled-work",
			title: "Daily Research",
		})

		try {
			await expect(
				route.POST({
					params: { id: "daily-research" },
					request: new Request("http://test/api/tasks/daily-research/run", {
						method: "POST",
						body: "{}",
						headers: { "content-type": "application/json" },
					}),
				} as unknown as Parameters<typeof route.POST>[0]),
			).rejects.toMatchObject({
				status: 409,
				body: { message: expect.stringContaining("already running") as unknown as string },
			})
		} finally {
			release()
		}
	})

	it("rejects object-valued manual run inputs instead of stringifying them", async () => {
		const { route, createTaskRun, enqueueManualTaskRun } = await loadRoute()

		await expect(
			route.POST({
				params: { id: "daily-research" },
				request: new Request("http://test/api/tasks/daily-research/run", {
					method: "POST",
					body: JSON.stringify({ inputs: { payload: { nested: true } } }),
					headers: { "content-type": "application/json" },
				}),
			} as unknown as Parameters<typeof route.POST>[0]),
		).rejects.toMatchObject({ status: 400 })

		expect(createTaskRun).not.toHaveBeenCalled()
		expect(enqueueManualTaskRun).not.toHaveBeenCalled()
	})

	it("rejects a manual run when the same task already has queued work", async () => {
		const { route, getActiveWorkItemForTask } = await loadRoute()
		getActiveWorkItemForTask.mockReturnValue({
			id: "queued-work",
			taskId: "daily-research",
			status: "queued",
		})

		await expect(
			route.POST({
				params: { id: "daily-research" },
				request: new Request("http://test/api/tasks/daily-research/run", {
					method: "POST",
					body: "{}",
					headers: { "content-type": "application/json" },
				}),
			} as unknown as Parameters<typeof route.POST>[0]),
		).rejects.toMatchObject({
			status: 409,
			body: { message: expect.stringContaining("active work item") as unknown as string },
		})
	})

	it("stops an active scheduled task even when no manual live stream exists", async () => {
		const { route, guard } = await loadRoute()
		const abort = new AbortController()
		const release = guard.acquireTaskRun("daily-research", {
			source: "scheduled",
			runId: "scheduled-work",
			title: "Daily Research",
			abort,
		})

		try {
			const response = route.DELETE({
				params: { id: "daily-research" },
			} as unknown as Parameters<typeof route.DELETE>[0])

			expect(response.status).toBe(204)
			expect(abort.signal.aborted).toBe(true)
		} finally {
			release()
		}
	})

	it("cancels queued manual work before it starts", async () => {
		const { route, getActiveWorkItemForTask, finishWorkItem, updateTaskRun } = await loadRoute()
		getActiveWorkItemForTask.mockReturnValue({
			id: "manual-run",
			taskId: "daily-research",
			status: "queued",
		})

		const response = route.DELETE({
			params: { id: "daily-research" },
		} as unknown as Parameters<typeof route.DELETE>[0])

		expect(response.status).toBe(204)
		expect(finishWorkItem).toHaveBeenCalledWith("manual-run", "cancelled", "Manual task run cancelled before start")
		expect(updateTaskRun).toHaveBeenCalledWith(
			"manual-run",
			expect.objectContaining({
				status: "cancelled",
				error: "Manual task run cancelled before start",
			}),
		)
	})
})
