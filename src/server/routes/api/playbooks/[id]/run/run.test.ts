import { describe, expect, it, vi, afterEach } from "vitest"
import type { EnqueueManualPlaybookInput } from "$lib/server/playbooks/queue"

async function loadRoute(runAs?: "caller" | "global") {
	vi.resetModules()
	const createPlaybookRun = vi.fn()
	const getPlaybookRun = vi.fn((): unknown => null)
	const enqueueManualPlaybookRun = vi.fn((input: EnqueueManualPlaybookInput) => ({
		id: input.id,
		playbookId: input.playbookId,
		scheduleId: `playbook:${input.playbookId}:manual`,
		status: "queued",
	}))
	const getActiveWorkItemForPlaybook = vi.fn((): unknown => null)
	const finishWorkItem = vi.fn(() => ({ id: "work", status: "cancelled" }))
	const updatePlaybookRun = vi.fn()
	const runWithUserContext = vi.fn((_userId: string, fn: () => unknown) => fn())
	vi.doMock("$lib/server/playbooks/queue-worker", () => ({
		ensurePlaybookQueueStarted: vi.fn(() => Promise.resolve()),
		wakePlaybookQueue: vi.fn(),
	}))
	vi.doMock("$lib/server/core/users", () => ({
		DEFAULT_USER_ID: "ari",
		runWithUserContext,
	}))
	vi.doMock("$lib/server/playbooks/definitions", () => ({
		getPlaybook: vi.fn(() => ({
			id: "daily-research",
			name: "Daily Research",
			runAs,
			enabled: true,
			schedule: null,
			steps: [],
		})),
		lintPlaybook: vi.fn(() => ({ ok: true, errors: [], warnings: [] })),
	}))
	vi.doMock("$lib/server/core/settings", () => ({
		loadSettings: vi.fn(() => Promise.resolve({ defaultModel: "test-model" })),
	}))
	vi.doMock("$lib/server/playbooks/queue", () => ({
		enqueueManualPlaybookRun,
	}))
	vi.doMock("$lib/server/core/app-store", () => ({
		getAppHandle: () => ({
			withPlaybookTransaction: (fn: () => unknown) => fn(),
			createPlaybookRun,
			getPlaybookRun,
			getActiveWorkItemForPlaybook,
			finishWorkItem,
			updatePlaybookRun,
		}),
	}))
	const guard = await import("$lib/server/playbooks/run-guard")
	const route = await import("./route")
	return {
		route,
		guard,
		createPlaybookRun,
		getPlaybookRun,
		enqueueManualPlaybookRun,
		getActiveWorkItemForPlaybook,
		finishWorkItem,
		updatePlaybookRun,
		runWithUserContext,
	}
}

afterEach(() => {
	vi.resetModules()
	vi.doUnmock("$lib/server/playbooks/queue-worker")
	vi.doUnmock("$lib/server/core/users")
	vi.doUnmock("$lib/server/playbooks/definitions")
	vi.doUnmock("$lib/server/core/settings")
	vi.doUnmock("$lib/server/playbooks/queue")
	vi.doUnmock("$lib/server/core/app-store")
})

describe("/api/playbooks/[id]/run", () => {
	it("reattaches to an accepted run after interruption without enqueueing another capture", async () => {
		const { createPlaybookRun, getPlaybookRun, enqueueManualPlaybookRun } = await loadRoute("caller")
		const { startManualPlaybookRun } = await import("$lib/server/playbooks/manual-runs")
		const request = {
			runId: "accepted-job",
			playbookId: "daily-research",
			triggeringUserId: "ari",
			body: { inputs: { sources: [{ session_id: "chat", message_id: 7 }] } },
		}
		expect(await startManualPlaybookRun(request)).toEqual({ playbookRunId: "accepted-job" })
		getPlaybookRun.mockReturnValue(createPlaybookRun.mock.calls[0][0])
		expect(await startManualPlaybookRun(request)).toEqual({ playbookRunId: "accepted-job" })
		expect(createPlaybookRun).toHaveBeenCalledOnce()
		expect(enqueueManualPlaybookRun).toHaveBeenCalledOnce()
		await expect(startManualPlaybookRun({ ...request, body: { inputs: { different: true } } })).rejects.toThrow(
			"identity conflicts",
		)
	})

	it("persists and queues caller context, using authenticated identity rather than body overrides", async () => {
		const { route, createPlaybookRun, enqueueManualPlaybookRun, runWithUserContext } = await loadRoute("caller")
		await route.POST({
			params: { id: "daily-research" },
			locals: { userId: "maria" },
			request: new Request("http://test/api/playbooks/daily-research/run", {
				method: "POST",
				body: JSON.stringify({ runAsUserId: "other-user", inputs: { runAsUserId: "other-user" } }),
				headers: { "content-type": "application/json" },
			}),
		} as unknown as Parameters<typeof route.POST>[0])
		expect(createPlaybookRun).toHaveBeenCalledWith(
			expect.objectContaining({ triggeringUserId: "maria", runAsUserId: "maria" }),
			expect.any(Number),
		)
		expect(enqueueManualPlaybookRun).toHaveBeenCalledWith(
			expect.objectContaining({ runAsUserId: "maria" }),
			expect.any(Number),
			expect.any(Object),
		)
		expect(runWithUserContext).toHaveBeenCalledWith("maria", expect.any(Function))
	})
	it("creates an app-level durable playbook run for a manual run", async () => {
		const { route, createPlaybookRun, enqueueManualPlaybookRun, runWithUserContext } = await loadRoute()

		const response = await route.POST({
			params: { id: "daily-research" },
			locals: { userId: "maria" },
			request: new Request("http://test/api/playbooks/daily-research/run", {
				method: "POST",
				body: JSON.stringify({
					inputs: { symbol: "AIR.EU", entities: ["Daphne", "Aristeidis"] },
					reasoning_effort: "xhigh",
				}),
				headers: { "content-type": "application/json" },
			}),
		} as unknown as Parameters<typeof route.POST>[0])

		expect(response.headers.get("X-Playbook-Run-Id")).toEqual(expect.any(String))
		expect(createPlaybookRun).toHaveBeenCalledWith(
			expect.objectContaining({
				id: expect.any(String) as unknown,
				playbookId: "daily-research",
				playbookHash: expect.stringMatching(/^sha256:/) as unknown as string,
				mode: "manual",
				triggeringUserId: "maria",
				runAsUserId: "clara",
				title: "Daily Research",
				status: "queued",
				inputs: { symbol: "AIR.EU", entities: ["Daphne", "Aristeidis"] },
				workItemId: expect.any(String) as unknown,
			}),
			expect.any(Number),
		)
		expect(enqueueManualPlaybookRun).toHaveBeenCalledWith(
			expect.objectContaining({
				id: expect.any(String) as unknown,
				playbookId: "daily-research",
				playbookName: "Daily Research",
				runAsUserId: "clara",
				inputs: { symbol: "AIR.EU", entities: ["Daphne", "Aristeidis"] },
				reasoningEffort: "xhigh",
			}),
			expect.any(Number),
			expect.any(Object),
		)
		expect(runWithUserContext).toHaveBeenCalledWith("clara", expect.any(Function))
	})

	it("rejects a manual run when the same playbook is already active", async () => {
		const { route, guard } = await loadRoute()
		const release = guard.acquirePlaybookRun("daily-research", {
			source: "queued",
			runId: "queued-work",
			title: "Daily Research",
		})

		try {
			await expect(
				route.POST({
					params: { id: "daily-research" },
					request: new Request("http://test/api/playbooks/daily-research/run", {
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

	it("rejects a non-object manual input envelope", async () => {
		const { route, createPlaybookRun, enqueueManualPlaybookRun } = await loadRoute()

		await expect(
			route.POST({
				params: { id: "daily-research" },
				request: new Request("http://test/api/playbooks/daily-research/run", {
					method: "POST",
					body: JSON.stringify({ inputs: ["invalid root"] }),
					headers: { "content-type": "application/json" },
				}),
			} as unknown as Parameters<typeof route.POST>[0]),
		).rejects.toMatchObject({ status: 400 })

		expect(createPlaybookRun).not.toHaveBeenCalled()
		expect(enqueueManualPlaybookRun).not.toHaveBeenCalled()
	})

	it("rejects a manual run when the same playbook already has queued work", async () => {
		const { route, getActiveWorkItemForPlaybook } = await loadRoute()
		getActiveWorkItemForPlaybook.mockReturnValue({
			id: "queued-work",
			playbookId: "daily-research",
			status: "queued",
		})

		await expect(
			route.POST({
				params: { id: "daily-research" },
				request: new Request("http://test/api/playbooks/daily-research/run", {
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

	it("stops an active queued playbook even when no manual live stream exists", async () => {
		const { route, guard } = await loadRoute()
		const abort = new AbortController()
		const release = guard.acquirePlaybookRun("daily-research", {
			source: "queued",
			runId: "queued-work",
			title: "Daily Research",
			abort,
		})

		try {
			const response = route.DELETE({
				url: new URL("http://test/api/playbooks/daily-research/run"),
				params: { id: "daily-research" },
			} as unknown as Parameters<typeof route.DELETE>[0])

			expect(response.status).toBe(204)
			expect(abort.signal.aborted).toBe(true)
		} finally {
			release()
		}
	})

	it("cancels queued manual work before it starts", async () => {
		const { route, getActiveWorkItemForPlaybook, finishWorkItem, updatePlaybookRun } = await loadRoute()
		getActiveWorkItemForPlaybook.mockReturnValue({
			id: "manual-run",
			playbookId: "daily-research",
			status: "queued",
		})

		const response = route.DELETE({
			url: new URL("http://test/api/playbooks/daily-research/run"),
			params: { id: "daily-research" },
		} as unknown as Parameters<typeof route.DELETE>[0])

		expect(response.status).toBe(204)
		expect(finishWorkItem).toHaveBeenCalledWith(
			"manual-run",
			"cancelled",
			"Manual playbook run cancelled before start",
		)
		expect(updatePlaybookRun).toHaveBeenCalledWith(
			"manual-run",
			expect.objectContaining({
				status: "cancelled",
				error: "Manual playbook run cancelled before start",
			}),
		)
	})
})

it("requires explicit receipt opt-in and preserves legacy SSE negotiation", async () => {
	const { route } = await loadRoute()
	const { LIVE_RECEIPT_HEADER } = await import("@clara/shared")
	const event = (request: Request) => ({
		params: { id: "daily-research" },
		locals: { userId: "ari" },
		request,
		url: new URL(request.url),
		cookies: { get: () => undefined, set: () => undefined, delete: () => undefined },
	})
	const receipt = await route.POST(
		event(
			new Request("http://localhost/api/playbooks/daily-research/run", {
				method: "POST",
				headers: { "Content-Type": "application/json", [LIVE_RECEIPT_HEADER]: "1" },
				body: "{}",
			}),
		),
	)
	expect(receipt.headers.get("content-type")).toContain("application/json")
	expect(await receipt.json()).toMatchObject({ playbookRunId: expect.any(String) as unknown })
	const legacy = route.GET(
		event(
			new Request("http://localhost/api/playbooks/daily-research/run", {
				headers: { Accept: "application/json" },
			}),
		),
	)
	expect(legacy.status).toBe(204)
})
