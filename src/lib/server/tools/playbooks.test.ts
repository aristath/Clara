import { RuntimeShutdownError } from "../core/shutdown"
import { beforeEach, describe, expect, it, vi } from "vitest"

const startManualPlaybookRunMock = vi.hoisted(() => vi.fn(() => Promise.resolve({ playbookRunId: "run-123" })))
const listPlaybooksMock = vi.hoisted(() =>
	vi.fn(() => [
		{
			id: "rate-security",
			name: "Rate Security",
			description: "Produce a security rating.",
			enabled: true,
			schedule: null,
			steps: [],
		},
		{
			id: "draft-note",
			name: "Draft Note",
			enabled: false,
			schedule: null,
			steps: [],
		},
	]),
)
const getPlaybookByNameMock = vi.hoisted(() =>
	vi.fn(
		(nameOrId: string) =>
			listPlaybooksMock().find(
				(playbook) =>
					playbook.id.toLowerCase() === nameOrId.trim().toLowerCase() ||
					playbook.name.toLowerCase() === nameOrId.trim().toLowerCase(),
			) ?? null,
	),
)
const appMock = vi.hoisted(() => ({
	getPlaybookRun: vi.fn(),
	getPlaybookRunOutput: vi.fn(),
	listPlaybookRunEvents: vi.fn(),
}))

vi.mock("../playbooks/manual-runs", () => ({
	startManualPlaybookRun: startManualPlaybookRunMock,
	cancelManualPlaybookRun: vi.fn(),
}))

vi.mock("../playbooks/definitions", () => ({
	getPlaybookByName: getPlaybookByNameMock,
	listPlaybooks: listPlaybooksMock,
}))

vi.mock("../core/users", () => ({
	currentUserId: () => "ari",
}))

vi.mock("../core/app-store", () => ({
	getAppHandle: () => appMock,
}))

function playbookTool(name: string) {
	return import("./playbooks").then(({ playbookTools }) => {
		const tool = playbookTools.find((candidate) => candidate.name === name)
		if (!tool) throw new Error(`Missing playbook tool ${name}`)
		return tool
	})
}

describe("playbook tools", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		startManualPlaybookRunMock.mockClear()
		listPlaybooksMock.mockClear()
		getPlaybookByNameMock.mockClear()
		appMock.getPlaybookRun.mockReset()
		appMock.listPlaybookRunEvents.mockReset().mockReturnValue([])
		appMock.getPlaybookRunOutput.mockImplementation(() => {
			const event = (
				appMock.listPlaybookRunEvents() as { stepId: string; payload: { output: string; label?: string } }[]
			).at(-1)
			return event
				? { stepId: event.stepId, label: event.payload.label ?? event.stepId, output: event.payload.output }
				: null
		})
		appMock.getPlaybookRun.mockReturnValue({
			id: "run-123",
			playbookId: "rate-security",
			title: "Rate Security",
			status: "succeeded",
			currentStepId: null,
			error: null,
		})
	})

	it("lists configured playbooks", async () => {
		const tool = await playbookTool("list_playbooks")
		const result = await tool.execute({})

		expect(result).toMatchObject({ ok: true })
		expect(typeof result === "string" ? result : result.text).toContain("rate-security")
		expect(typeof result === "string" ? result : result.text).toContain("draft-note")
	})

	it("lists playbooks independently of legacy enabled metadata", async () => {
		const tool = await playbookTool("list_playbooks")
		const result = await tool.execute({ enabled_only: true })
		const text = typeof result === "string" ? result : result.text

		expect(text).toContain("rate-security")
		expect(text).toContain("draft-note")
		expect(text).not.toContain("disabled")
	})

	it("starts a durable manual playbook run by id or exact name", async () => {
		const tool = await playbookTool("run_playbook")
		const result = await tool.execute({
			playbook_id: "Rate Security",
			inputs: { symbol: "CAT.3750.AS", refresh: true, limit: 3, entities: ["Daphne", "Αριστείδης"] },
			reasoning_effort: "xhigh",
		})

		expect(getPlaybookByNameMock).toHaveBeenCalledWith("Rate Security")
		expect(startManualPlaybookRunMock).toHaveBeenCalledWith({
			playbookId: "rate-security",
			triggeringUserId: "ari",
			runId: undefined,
			body: {
				inputs: { symbol: "CAT.3750.AS", refresh: true, limit: 3, entities: ["Daphne", "Αριστείδης"] },
				reasoning_effort: "xhigh",
			},
		})
		if (typeof result === "string") throw new Error("expected a structured tool result, got a string")
		if (tool.definition.type !== "function") throw new Error("expected a function tool")
		expect(tool.definition.function.parameters).toMatchObject({
			properties: { inputs: { additionalProperties: {} } },
		})
		expect(result.ok).toBe(true)
		expect(result.data).toMatchObject({
			runId: "run-123",
			playbookId: "rate-security",
			status: "succeeded",
			final: true,
		})
	})

	it("waits for completion using the accepted job identity, with no status-call round trip", async () => {
		vi.useFakeTimers()
		try {
			let status = "queued"
			appMock.getPlaybookRun.mockImplementation(() => ({ id: "run-123", playbookId: "rate-security", status }))
			const tool = await playbookTool("run_playbook")
			let finished = false
			const result = Promise.resolve(
				tool.execute(
					{ playbook_id: "rate-security", inputs: { sources: [{ session_id: "chat", message_id: 7 }] } },
					{ parentJobId: "accepted-job" },
				),
			).then((value) => {
				finished = true
				return value
			})
			await vi.advanceTimersByTimeAsync(301_000)
			expect(finished).toBe(false)
			expect(startManualPlaybookRunMock).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({
					runId: "accepted-job",
					body: expect.objectContaining({
						inputs: { sources: [{ session_id: "chat", message_id: 7 }] },
					}) as unknown,
				}),
			)
			status = "succeeded"
			await vi.advanceTimersByTimeAsync(1000)
			expect(await result).toMatchObject({ ok: true, data: { status: "succeeded", final: true } })
		} finally {
			vi.useRealTimers()
		}
	})
	it("reports pending reads as successful observations and terminal failures as failures", async () => {
		const tool = await playbookTool("read_playbook_run")
		for (const status of ["queued", "running", "waiting", "failed", "cancelled", "interrupted"]) {
			appMock.getPlaybookRun.mockReturnValue({ id: "run-123", status, error: "failure" })
			expect(await tool.execute({ run_id: "run-123" })).toMatchObject({
				ok: ["queued", "running", "waiting"].includes(status),
				data: { status },
			})
		}
	})
	it("cancels only its own durable run when the waiting tool is explicitly aborted", async () => {
		const { cancelManualPlaybookRun } = await import("../playbooks/manual-runs")
		appMock.getPlaybookRun.mockReturnValue({ id: "run-123", status: "running" })
		const controller = new AbortController()
		const tool = await playbookTool("run_playbook")
		const result = Promise.resolve(tool.execute({ playbook_id: "rate-security" }, { signal: controller.signal }))
		const rejected = expect(result).rejects.toThrow()
		await Promise.resolve()
		await Promise.resolve()
		await Promise.resolve()
		controller.abort()
		await rejected
		expect(cancelManualPlaybookRun).toHaveBeenCalledWith("rate-security", "run-123")
	})

	it("detaches a shutdown waiter without explicitly cancelling its accepted run", async () => {
		const { cancelManualPlaybookRun } = await import("../playbooks/manual-runs")
		appMock.getPlaybookRun.mockReturnValue({ id: "run-123", status: "running" })
		const controller = new AbortController()
		const tool = await playbookTool("run_playbook")
		const pending = Promise.resolve(tool.execute({ playbook_id: "rate-security" }, { signal: controller.signal }))
		const rejected = expect(pending).rejects.toThrow()
		await Promise.resolve()
		await Promise.resolve()
		await Promise.resolve()
		controller.abort(new RuntimeShutdownError())
		await rejected
		expect(cancelManualPlaybookRun).not.toHaveBeenCalled()
	})

	it("rejects a queue wait inside a parent playbook and directs it to the existing nested helper", async () => {
		const tool = await playbookTool("run_playbook")
		await expect(tool.execute({ playbook_id: "rate-security" }, { playbookId: "parent" })).rejects.toThrow(
			"runPlaybook() helper",
		)
		expect(startManualPlaybookRunMock).not.toHaveBeenCalled()
	})

	it("returns proven completion if cancellation races with an already completed save", async () => {
		let status = "running"
		appMock.getPlaybookRun.mockImplementation(() => ({ id: "run-123", status }))
		const controller = new AbortController()
		const tool = await playbookTool("run_playbook")
		const pending = Promise.resolve(tool.execute({ playbook_id: "rate-security" }, { signal: controller.signal }))
		await Promise.resolve()
		await Promise.resolve()
		await Promise.resolve()
		status = "succeeded"
		controller.abort()
		expect(await pending).toMatchObject({ ok: true, data: { status: "succeeded", final: true } })
	})

	it("reads a durable playbook run status and final output", async () => {
		appMock.getPlaybookRun.mockReturnValue({
			id: "run-123",
			playbookId: "rate-security",
			title: "Rate Security",
			status: "succeeded",
			currentStepId: null,
			error: null,
		})
		appMock.listPlaybookRunEvents.mockReturnValue([
			{
				eventType: "node:complete",
				stepId: "rate-security",
				payload: {
					label: "Rate Security",
					output: '{"symbol":"CAT.3750.AS","rating":0.72,"rationale":"Solid."}',
				},
			},
		])

		const tool = await playbookTool("read_playbook_run")
		const result = await tool.execute({ run_id: "run-123" })

		if (typeof result === "string") throw new Error("expected a structured tool result, got a string")
		expect(result.ok).toBe(true)
		expect(result.text).toContain('"rating":0.72')
		expect(result.data).toMatchObject({
			runId: "run-123",
			playbookId: "rate-security",
			status: "succeeded",
			final: true,
			outputStepId: "rate-security",
		})
	})
})
