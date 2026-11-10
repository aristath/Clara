import { beforeAll, describe, expect, it } from "vitest"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { PLAYBOOKS_DIR } from "../core/paths"
import { settingsMutation } from "../core/settings-engine"
import { testTool, testToolContext } from "./native-tool-test-support"
import { nativeRuntime, publishRuntimeOperations } from "../../../server/native-playbook-test-support"

beforeAll(async () => {
	await settingsMutation("save-device", {
		value: {
			defaultModel: "controlled-no-model",
			llmBaseUrl: "http://127.0.0.1:1/v1",
			mcpServers: [],
			memoryContext: { enabled: false },
		},
	})
	for (const [id, name, description, enabled] of [
		["rate-security", "Rate Security", "Produce a security rating.", true],
		["draft-note", "Draft Note", "", false],
	] as const) {
		const directory = join(PLAYBOOKS_DIR, id)
		mkdirSync(directory, { recursive: true })
		writeFileSync(
			join(directory, "playbook.json"),
			JSON.stringify({ name, description, enabled, schedule: null, runAs: "caller", cwd: directory }),
		)
		writeFileSync(join(directory, "playbook.js"), 'await finish({ok:true,text:"Rated",data:{rating:0.72}});')
	}
})

describe("playbook tools through the native owner", () => {
	it("lists configured playbooks", async () => {
		const result = await testTool("list_playbooks").execute({})
		expect(result).toMatchObject({ ok: true })
		expect(typeof result === "string" ? result : result.text).toContain("rate-security")
		expect(typeof result === "string" ? result : result.text).toContain("draft-note")
	})

	it("lists playbooks independently of legacy enabled metadata", async () => {
		const result = await testTool("list_playbooks").execute({ enabled_only: true })
		const text = typeof result === "string" ? result : result.text
		expect(text).toContain("rate-security")
		expect(text).toContain("draft-note")
		expect(text).not.toContain("disabled")
	})

	it("starts a durable manual playbook run by id or exact name", async () => {
		const tool = testTool("run_playbook")
		const inputs = { symbol: "EXAMPLE.US", refresh: true, limit: 3, entities: ["Mary", "Τζον"] }
		const result = await tool.execute(
			{ playbook_id: "Rate Security", inputs, reasoning_effort: "xhigh" },
			testToolContext(),
		)
		if (typeof result === "string") throw new Error("Expected a structured tool result")
		if (tool.definition.type !== "function") throw new Error("Expected a function tool")
		expect(tool.definition.function.parameters).toMatchObject({
			properties: { inputs: { additionalProperties: {} } },
		})
		expect(result.ok).toBe(true)
		expect(result.data).toMatchObject({ playbookId: "rate-security", status: "succeeded", final: true })
		expect(nativeRuntime.getPlaybookRun(String(result.data?.runId))).toMatchObject({
			playbookId: "rate-security",
			triggeringUserId: "user-1",
			inputs,
			reasoningEffort: "xhigh",
			status: "succeeded",
		})
	})

	it("reports pending reads as successful observations and terminal failures as failures", async () => {
		for (const status of ["queued", "running", "waiting", "failed", "cancelled", "interrupted"]) {
			const id = `read-${status}`
			await publishRuntimeOperations([
				{
					method: "createPlaybookRun",
					args: [{ id, playbookId: "rate-security", mode: "manual", runAsUserId: "user-1" }],
				},
				{ method: "updatePlaybookRun", args: [id, { status, error: "failure" }] },
			])
			expect(await testTool("read_playbook_run").execute({ run_id: id })).toMatchObject({
				ok: ["queued", "running", "waiting"].includes(status),
				data: { status },
			})
		}
	})

	it("rejects a queue wait inside a parent playbook and directs it to the existing nested helper", async () => {
		const before = nativeRuntime.listWorkItems()
		await expect(
			testTool("run_playbook").execute({ playbook_id: "rate-security" }, { playbookId: "parent" }),
		).rejects.toThrow("runPlaybook() helper")
		expect(nativeRuntime.listWorkItems()).toEqual(before)
	})

	it("reads a durable playbook run status and final output", async () => {
		const id = "saved-rating"
		await publishRuntimeOperations([
			{
				method: "createPlaybookRun",
				args: [{ id, playbookId: "rate-security", title: "Rate Security", mode: "manual", runAsUserId: "user-1" }],
			},
			{
				method: "recordExecutionEvent",
				args: [
					id,
					{
						type: "node:complete",
						id: "rate-security",
						label: "Rate Security",
						output: '{"symbol":"EXAMPLE.US","rating":0.72,"rationale":"Solid."}',
					},
					{},
					null,
					false,
				],
			},
			{ method: "updatePlaybookRun", args: [id, { status: "succeeded" }] },
		])
		const result = await testTool("read_playbook_run").execute({ run_id: id })
		if (typeof result === "string") throw new Error("Expected a structured tool result")
		expect(result.ok).toBe(true)
		expect(result.text).toContain('"rating":0.72')
		expect(result.data).toMatchObject({
			runId: id,
			playbookId: "rate-security",
			status: "succeeded",
			final: true,
			outputStepId: "rate-security",
		})
	})
})
