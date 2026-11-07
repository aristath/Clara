import { RuntimeShutdownError } from "../core/shutdown"
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { PLAYBOOKS_DIR } from "../core/paths"
import { testTool } from "./native-tool-test-support"
import { manualPlaybookEffect } from "../../../server/tool-playbook-effect"
import type { ToolJob } from "./jobs/model"

const startManualPlaybookRunMock = vi.hoisted(() => vi.fn(() => Promise.resolve({ playbookRunId: "run-123" })))
const appMock = vi.hoisted(() => ({
	getPlaybookRun: vi.fn(),
	getPlaybookRunOutput: vi.fn(),
	listPlaybookRunEvents: vi.fn(),
}))

vi.mock("../playbooks/manual-runs", () => ({
	startManualPlaybookRun: startManualPlaybookRunMock,
	cancelManualPlaybookRun: vi.fn(),
}))

vi.mock("../core/app-store", () => ({
	getAppHandle: () => appMock,
}))

const playbookTool = testTool
const physicalRun = (signal?: AbortSignal) =>
	manualPlaybookEffect(
		{ playbookId: "rate-security", inputs: { sources: [{ session_id: "chat", message_id: 7 }] } },
		{ id: "accepted-job", owner: { userId: "user-1", runId: "fixture", workspace: "/tmp" } } as ToolJob,
		signal ?? new AbortController().signal,
	)
beforeAll(() => {
	for (const [id, name, description, enabled] of [
		["rate-security", "Rate Security", "Produce a security rating.", true],
		["draft-note", "Draft Note", "", false],
	] as const) {
		const directory = join(PLAYBOOKS_DIR, id)
		mkdirSync(directory, { recursive: true })
		writeFileSync(join(directory, "playbook.json"), JSON.stringify({ name, description, enabled, schedule: null }))
		writeFileSync(join(directory, "playbook.js"), "// Controlled native tool fixture.\n")
	}
})

describe("playbook tools", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		startManualPlaybookRunMock.mockClear()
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
		const tool = playbookTool("list_playbooks")
		const result = await tool.execute({})

		expect(result).toMatchObject({ ok: true })
		expect(typeof result === "string" ? result : result.text).toContain("rate-security")
		expect(typeof result === "string" ? result : result.text).toContain("draft-note")
	})

	it("lists playbooks independently of legacy enabled metadata", async () => {
		const tool = playbookTool("list_playbooks")
		const result = await tool.execute({ enabled_only: true })
		const text = typeof result === "string" ? result : result.text

		expect(text).toContain("rate-security")
		expect(text).toContain("draft-note")
		expect(text).not.toContain("disabled")
	})

	it("starts a durable manual playbook run by id or exact name", async () => {
		const tool = playbookTool("run_playbook")
		const result = await tool.execute({
			playbook_id: "Rate Security",
			inputs: { symbol: "EXAMPLE.US", refresh: true, limit: 3, entities: ["Mary", "Τζον"] },
			reasoning_effort: "xhigh",
		})

		expect(startManualPlaybookRunMock).toHaveBeenCalledWith({
			playbookId: "rate-security",
			triggeringUserId: "user-1",
			runId: expect.any(String) as unknown,
			body: {
				inputs: { symbol: "EXAMPLE.US", refresh: true, limit: 3, entities: ["Mary", "Τζον"] },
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
			let finished = false
			const result = physicalRun().then((value) => {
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
			expect(await result).toMatchObject({ run: { status: "succeeded" } })
		} finally {
			vi.useRealTimers()
		}
	})
	it("reports pending reads as successful observations and terminal failures as failures", async () => {
		const tool = playbookTool("read_playbook_run")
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
		const result = physicalRun(controller.signal)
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
		const pending = physicalRun(controller.signal)
		const rejected = expect(pending).rejects.toThrow()
		await Promise.resolve()
		await Promise.resolve()
		await Promise.resolve()
		controller.abort(new RuntimeShutdownError())
		await rejected
		expect(cancelManualPlaybookRun).not.toHaveBeenCalled()
	})

	it("rejects a queue wait inside a parent playbook and directs it to the existing nested helper", async () => {
		const tool = playbookTool("run_playbook")
		await expect(tool.execute({ playbook_id: "rate-security" }, { playbookId: "parent" })).rejects.toThrow(
			"runPlaybook() helper",
		)
		expect(startManualPlaybookRunMock).not.toHaveBeenCalled()
	})

	it("returns proven completion if cancellation races with an already completed save", async () => {
		let status = "running"
		appMock.getPlaybookRun.mockImplementation(() => ({ id: "run-123", status }))
		const controller = new AbortController()
		const pending = physicalRun(controller.signal)
		await Promise.resolve()
		await Promise.resolve()
		await Promise.resolve()
		status = "succeeded"
		controller.abort()
		expect(await pending).toMatchObject({ run: { status: "succeeded" } })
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
					output: '{"symbol":"EXAMPLE.US","rating":0.72,"rationale":"Solid."}',
				},
			},
		])

		const tool = playbookTool("read_playbook_run")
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
