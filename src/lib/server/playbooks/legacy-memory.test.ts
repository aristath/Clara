import { existsSync, readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { randomUUID } from "node:crypto"
import { afterEach, describe, expect, it, vi } from "vitest"
import { runOrchestrator, type OrchestratorCheckpoint, type OrchestratorRuntime } from "./orchestrator-runner"
import { createStepControl } from "./step-control"
import { decodePlaybookResult } from "./result"
import { folderToPlaybookDefinition } from "./loader"
import { getPlaybook } from "./definitions"
import { chatStore } from "../chat/file-store.ts"
import { runWithUserContext, userDataDir } from "../core/users.ts"
import { legacyMemoriesDirectory, memoryId } from "../legacy/store.ts"
import type { ExecutionEvent } from "./execution-types"
import type { ToolResult } from "../tools/types"
import { getBuiltinToolCatalog } from "../tools/registry"

const model = vi.hoisted(() => ({ output: "", prompts: [] as string[], toolModes: [] as unknown[] }))
vi.mock("./llm-tokens", () => ({
	// eslint-disable-next-line require-yield, @typescript-eslint/require-await -- Stub returns metadata through the same generator contract.
	yieldTokens: async function* (
		_id: string,
		_client: unknown,
		_model: string,
		prompt: string,
		_mcp: unknown,
		options?: { useTools?: boolean },
	): AsyncGenerator<ExecutionEvent, string> {
		model.prompts.push(prompt)
		model.toolModes.push(options?.useTools)
		return model.output
	},
}))

const playbookDir = join(process.cwd(), "data", "playbooks", "capture-legacy-memory")
afterEach(() => {
	model.prompts.length = 0
	model.toolModes.length = 0
	vi.restoreAllMocks()
})

async function capture(
	inputs: Record<string, string>,
	runId = randomUUID(),
	checkpoint?: OrchestratorCheckpoint,
	permissions: OrchestratorRuntime["toolPermissionScope"]["settings"] = {},
	durable = true,
): Promise<ToolResult> {
	const runtime: OrchestratorRuntime = {
		playbookDir,
		workDir: userDataDir(),
		workspace: userDataDir(),
		playbookId: "capture-legacy-memory",
		runId: durable ? runId : undefined,
		toolPermissionScope: { profile: "playbooks", settings: permissions },
		toolContext: { playbookId: "capture-legacy-memory" },
		mcpHandles: [],
		client: {} as never,
		model: "stubbed",
		stepControl: createStepControl({ timeout: 0 }),
		stepId: "orchestrator",
		stepLabel: "Capture memory",
		loopPath: "",
		logFn: () => undefined,
		initialOutputs: inputs,
		checkpoint,
	}
	const generator = runOrchestrator(join(playbookDir, "playbook.js"), runtime)
	let result = await generator.next()
	while (!result.done) result = await generator.next()
	const receipt = decodePlaybookResult(result.value)
	if (!receipt) throw new Error("Missing structured memory receipt")
	return receipt
}

describe("bundled legacy memory capture", () => {
	it("is discoverable, caller-owned, and uses registered permission-controlled tools", () => {
		expect(folderToPlaybookDefinition(playbookDir, "capture-legacy-memory")).toMatchObject({
			id: "capture-legacy-memory",
			name: "Capture legacy memory",
			runAs: "caller",
		})
		expect(getPlaybook("capture-legacy-memory")).toMatchObject({ id: "capture-legacy-memory", runAs: "caller" })
		const tools = getBuiltinToolCatalog().filter((tool) => tool.name.startsWith("legacy_memory_"))
		expect(tools.map((tool) => tool.name).sort()).toEqual(["legacy_memory_prepare", "legacy_memory_store"])
		expect(tools.every((tool) => tool.category === "Legacy memories" && !!tool.description)).toBe(true)
	})
	it("uses exact originals across messages, excludes intervening discussion, and saves the receipt after persistence", async () => {
		const files = chatStore(),
			id = randomUUID()
		files.create({
			format: 1,
			id,
			name: "Source",
			name_source: "manual",
			created_at: 1,
			updated_at: 1,
			agent_id: null,
			archived_at: null,
			meta: {},
		})
		const first = files.appendMessage(id, "user", "  I went with Dimitra.\r\n")!
		files.appendMessage(id, "assistant", "<think>Invented reasoning</think> Assistant conclusion")
		files.appendMessage(id, "user", "Unrelated discussion")
		const last = files.appendMessage(id, "user", "Perhaps Eleni came too; I don't remember.")!
		model.output = JSON.stringify({
			title: "A trip",
			people: ["Dimitra", "Eleni"],
			retelling: "The narrator recalls a trip but is unsure who came.",
		})
		const result = await capture({
			sources: JSON.stringify([
				{ session_id: id, message_id: first.id },
				{ session_id: id, message_id: last.id },
			]),
		})
		expect(result.ok).toBe(true)
		const path = result.data!.path as string
		expect(existsSync(path)).toBe(true)
		const content = readFileSync(path, "utf8")
		expect(content).toContain("  I went with Dimitra.\r\n")
		expect(content).toContain("Perhaps Eleni came too; I don't remember.")
		expect(content).not.toContain("Invented reasoning")
		expect(content).not.toContain("Unrelated discussion")
		expect(model.prompts).toHaveLength(1)
		expect(model.toolModes).toEqual([false])
		expect(model.prompts[0]).not.toContain("Assistant conclusion")
		expect(model.prompts[0]).not.toContain("Unrelated discussion")
		expect(result.artifacts?.[0]).toMatchObject({ type: "memory", path, id: result.data!.id })
		expect(result.text).toContain(path)
	})
	it("does not allow model output to choose originals, identity, or destination", async () => {
		model.output = JSON.stringify({
			title: "Memory",
			accounts: [{ text: "Rewritten" }],
			capture_id: "other",
			path: "/tmp/injected",
		})
		const runId = randomUUID()
		await expect(capture({ account: "Original" }, runId)).rejects.toThrow(/Unknown metadata field/)
		expect(existsSync(join(legacyMemoriesDirectory(), `${memoryId(runId)}.md`))).toBe(false)
	})
	it("recovers after persistence but before checkpoint acknowledgment without repeating model work or writing twice", async () => {
		model.output = JSON.stringify({ title: "Original title", retelling: "A retelling" })
		const runId = randomUUID(),
			cache = new Map<string, string>()
		let crash = true
		const checkpoint: OrchestratorCheckpoint = {
			get: (key) => cache.get(key),
			set: (key, value) => {
				if (key === "call:2" && crash) {
					crash = false
					return Promise.reject(new Error("Crash after storage"))
				}
				cache.set(key, value)
				return Promise.resolve()
			},
		}
		const inputs = { account: "  Exact source\n" }
		await expect(capture(inputs, runId, checkpoint)).rejects.toThrow(/Crash after storage/)
		const path = join(legacyMemoriesDirectory(), `${memoryId(runId)}.md`)
		const savedBeforeRecovery = readFileSync(path, "utf8")
		model.output = JSON.stringify({ title: "New model response should never run" })
		const receipt = await capture(inputs, runId, checkpoint)
		expect(receipt.data).toMatchObject({ id: memoryId(runId), title: "Original title", replayed: true })
		expect(model.prompts).toHaveLength(1)
		expect(readFileSync(path, "utf8")).toBe(savedBeforeRecovery)
		expect(readdirSync(legacyMemoriesDirectory()).filter((name) => name.startsWith(memoryId(runId)))).toHaveLength(
			1,
		)
		await capture(inputs, runId, checkpoint)
		expect(model.prompts).toHaveLength(1)
	})
	it("saves identical accounts from separate runs and routes each user to their own collection", async () => {
		model.output = '{"title":"Shared recollection"}'
		const runId = randomUUID()
		const one = await runWithUserContext("legacy-caller-one", () => capture({ account: "Same words" }, runId))
		const two = await runWithUserContext("legacy-caller-two", () => capture({ account: "Same words" }, runId))
		expect(one.data!.path).toContain("/users/legacy-caller-one/legacy/memories/")
		expect(two.data!.path).toContain("/users/legacy-caller-two/legacy/memories/")
		expect(two.data!.id).not.toBe(one.data!.id)
		const three = await runWithUserContext("legacy-caller-one", () => capture({ account: "Same words" }))
		expect(three.data!.id).not.toBe(one.data!.id)
	})
	it("fails clearly for absent inputs, non-durable runs, invalid model metadata, and denied storage", async () => {
		model.output = '{"title":"X"}'
		await expect(capture({})).rejects.toThrow(/account/)
		await expect(capture({ account: "X" }, randomUUID(), undefined, {}, false)).rejects.toThrow(/durable/)
		model.output = "[]"
		await expect(capture({ account: "X" })).rejects.toThrow(/metadata must be an object/)
		model.output = '{"title":"X"}'
		const runId = randomUUID()
		await expect(
			capture({ account: "X" }, runId, undefined, {
				toolPermissions: {
					profiles: { playbooks: { default: "allow", tools: { legacy_memory_store: "deny" } } },
				},
			} as never),
		).rejects.toThrow(/denied for Playbooks/)
		expect(existsSync(join(legacyMemoriesDirectory(), `${memoryId(runId)}.md`))).toBe(false)
	})
})
