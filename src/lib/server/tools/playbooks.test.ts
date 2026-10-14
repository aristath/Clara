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
	listPlaybookRunEvents: vi.fn(),
}))

vi.mock("../playbooks/manual-runs", () => ({
	startManualPlaybookRun: startManualPlaybookRunMock,
}))

vi.mock("../playbooks/definitions", () => ({
	getPlaybookByName: getPlaybookByNameMock,
	listPlaybooks: listPlaybooksMock,
}))

vi.mock("../core/users", () => ({
	currentUserId: () => "ari",
}))

vi.mock("../core/app-db", () => ({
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
		startManualPlaybookRunMock.mockClear()
		listPlaybooksMock.mockClear()
		getPlaybookByNameMock.mockClear()
		appMock.getPlaybookRun.mockReset()
		appMock.listPlaybookRunEvents.mockReset()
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
			body: {
				inputs: { symbol: "CAT.3750.AS", refresh: "true", limit: "3", entities: '["Daphne","Αριστείδης"]' },
				reasoning_effort: "xhigh",
			},
		})
		if (typeof result === "string") throw new Error("expected a structured tool result, got a string")
		if (tool.definition.type !== "function") throw new Error("expected a function tool")
		expect(tool.definition.function.parameters).toMatchObject({
			properties: {
				inputs: {
					additionalProperties: {
						anyOf: expect.arrayContaining([{ type: "array", items: { type: "string" } }]) as unknown[],
					},
				},
			},
		})
		expect(result.ok).toBe(true)
		expect(result.data).toMatchObject({
			runId: "run-123",
			playbookId: "rate-security",
			status: "queued",
		})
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
