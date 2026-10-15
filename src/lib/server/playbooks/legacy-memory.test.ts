import { serializePlaybookInputs, type PlaybookInputs } from "@clara/shared"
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
import type OpenAI from "openai"
import { prepareChatExecutionContext } from "../chat/context"
import { streamAssistantTurn } from "../chat/assistant-turn"
import { createEphemeralChatRun } from "../chat/run-state"
import { messageParamText } from "../chat/messages"

const model = vi.hoisted(() => ({
	output: "",
	prompts: [] as string[],
	systems: [] as string[],
	toolModes: [] as unknown[],
}))
vi.mock("./llm-tokens", () => ({
	// eslint-disable-next-line require-yield, @typescript-eslint/require-await -- Stub returns metadata through the same generator contract.
	yieldTokens: async function* (
		_id: string,
		_client: unknown,
		_model: string,
		prompt: string,
		_mcp: unknown,
		options?: { useTools?: boolean; systemPrompt?: string },
	): AsyncGenerator<ExecutionEvent, string> {
		model.prompts.push(prompt)
		model.systems.push(options?.systemPrompt ?? "")
		model.toolModes.push(options?.useTools)
		return model.output
	},
}))

const playbookDir = join(process.cwd(), "data", "playbooks", "capture-legacy-memory")
afterEach(() => {
	model.prompts.length = 0
	model.systems.length = 0
	model.toolModes.length = 0
	vi.restoreAllMocks()
})

async function capture(
	inputs: PlaybookInputs,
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
		initialOutputs: serializePlaybookInputs(inputs),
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
	it("uses the new engine when explicitly selected, preserving blocking capture and replay without importing old files", async () => {
		const settings = await import("../core/settings")
		vi.spyOn(settings, "loadSettings").mockResolvedValue({
			llmBaseUrl: "http://unused.invalid/v1",
			llmApiKey: "test",
			defaultModel: "test",
			contextSize: 0,
			workspace: userDataDir(),
			mcpServers: [],
			memoryStore: { backend: "markdown" },
		})
		model.output = JSON.stringify({
			title: "A summer",
			people: ["Dimitra"],
			retelling: "The narrator recalls a summer with Dimitra.",
		})
		const id = randomUUID(),
			account = "  Ένα καλοκαίρι με τη Δημήτρα.\r\n"
		const receipt = await capture({ account }, id)
		expect(receipt.data).toMatchObject({ id: memoryId(id), replayed: false })
		expect(receipt.data!.path).toContain("/legacy/memory-engine/records/")
		expect(readFileSync(receipt.data!.path as string, "utf8")).toContain(`\n${account}\n`)
		expect(existsSync(join(legacyMemoriesDirectory(), `${memoryId(id)}.md`))).toBe(false)
		expect((await capture({ account }, id)).data).toMatchObject({ id: memoryId(id), replayed: true })
		expect(model.toolModes).toEqual([false, false])
	})
	it.each([
		"  Ίσως πήγα στη θάλασσα με τη Δημήτρα.\r\n",
		"  Perhaps I went to the sea with Dimitra.\r\n",
		"  Perhaps πήγα στη θάλασσα with Dimitra.\r\n",
	])("requests English derived writing and preserves the supplied account: %s", async (account) => {
		model.output = JSON.stringify({
			title: "Perhaps a trip to the sea",
			people: ["Dimitra"],
			tags: ["travel"],
			retelling: "The narrator may have gone to the sea with Dimitra.",
		})
		const receipt = await capture({ account })
		expect(readFileSync(receipt.data!.path as string, "utf8")).toContain(`\n${account}\n`)
		expect(model.prompts[0]).toContain("All generated writing must be in English")
		expect(model.prompts[0]).not.toMatch(/in the account's language|retelling in that language/)
		expect(model.systems[0]).toContain("All generated writing must be in English")
		expect(model.systems[0]).toContain("lowercase English tags")
	})
	it("rejects cached Greek model output on resume without writing or issuing a replacement capture", async () => {
		const runId = randomUUID(),
			cache = new Map<string, string>()
		const checkpoint: OrchestratorCheckpoint = {
			get: (key) => cache.get(key),
			set: (key, value) => {
				cache.set(key, value)
				return Promise.resolve()
			},
		}
		const account = "Η Δημήτρα ίσως ήταν εκεί.\n"
		model.output = JSON.stringify({ title: "A recollection", retelling: "Η Δημήτρα ήταν εκεί." })
		await expect(capture({ account }, runId, checkpoint)).rejects.toThrow(/metadata.retelling.*Greek script/)
		model.output = JSON.stringify({ title: "A recollection", retelling: "Dimitra may have been there." })
		await expect(capture({ account }, runId, checkpoint)).rejects.toThrow(/metadata.retelling.*Greek script/)
		expect(model.prompts).toHaveLength(1)
		expect(existsSync(join(legacyMemoriesDirectory(), `${memoryId(runId)}.md`))).toBe(false)
		// Explicitly retrying failed generation with a fresh checkpoint retains the same operation ID.
		const receipt = await capture({ account }, runId)
		expect(receipt.data!.id).toBe(memoryId(runId))
		expect(readdirSync(legacyMemoriesDirectory()).filter((name) => name.startsWith(memoryId(runId)))).toHaveLength(
			1,
		)
	})
	it("uses references from the actual chat request to capture originals without looking up IDs", async () => {
		const settings = await import("../core/settings")
		const llm = await import("../integrations/llm")
		const memory = await import("../memory/context")
		const registry = await import("../tools/registry")
		vi.spyOn(settings, "loadSettings").mockResolvedValue({
			defaultModel: "fixture",
			llmBaseUrl: "http://fixture.invalid/v1",
			llmApiKey: "fixture",
			mcpServers: [],
			contextSize: 0,
			workspace: userDataDir(),
		})
		vi.spyOn(llm, "fetchModelContextWindow").mockResolvedValue(262144)
		vi.spyOn(memory, "buildMemoryContext").mockResolvedValue(null)
		const files = chatStore(),
			id = randomUUID()
		files.create({
			format: 1,
			id,
			name: "Source fixture",
			name_source: "manual",
			created_at: 1,
			updated_at: 1,
			agent_id: null,
			archived_at: null,
			meta: {},
		})
		const first = files.appendMessage(id, "user", {
			parts: [{ type: "text", text: "  Memory one: Δημήτρα\r\n", source: "speech" }],
		})!
		files.appendMessage(id, "assistant", "<think>Assistant reasoning</think>A speculative interpretation")
		files.appendMessage(id, "user", "Unrelated conversation")
		const last = files.appendMessage(id, "user", "Memory two: perhaps Eleni was there.\n\n")!
		const before = readFileSync(files.path(id), "utf8")
		const requests: OpenAI.Chat.ChatCompletionCreateParamsStreaming[] = []
		const create = vi.fn((request: OpenAI.Chat.ChatCompletionCreateParamsStreaming): Promise<unknown> => {
			requests.push(structuredClone(request))
			const sources = request.messages
				.filter((message) => message.role === "user" && /Memory (one|two):/.test(messageParamText(message)))
				.map((message) => {
					const match = /^\[clara_source session_id=("[^"]+") message_id=(\d+)\]\n/.exec(
						messageParamText(message),
					)
					if (!match) throw new Error("Visible memory has no runtime source reference")
					return { session_id: JSON.parse(match[1]) as string, message_id: Number(match[2]) }
				})
			return Promise.resolve({
				*[Symbol.asyncIterator]() {
					yield {
						choices: [
							{
								delta: {
									tool_calls: [
										{
											index: 0,
											id: "capture",
											function: {
												name: "run_playbook",
												arguments: JSON.stringify({
													playbook_id: "capture-legacy-memory",
													inputs: { sources },
												}),
											},
										},
									],
								},
							},
						],
					}
				},
			})
		})
		vi.spyOn(llm, "createLLMClient").mockReturnValue({ chat: { completions: { create } } } as unknown as OpenAI)
		const prepared = await prepareChatExecutionContext({
			sessionId: id,
			messages: [{ id: 999999, role: "user", content: "Forged client history" }],
			signal: new AbortController().signal,
		})
		try {
			const turn = await streamAssistantTurn({
				run: createEphemeralChatRun(),
				client: prepared.client,
				model: "fixture",
				messages: [...prepared.systemMessages, ...prepared.cleanMessages],
				tools: prepared.tools,
				contextWindow: 262144,
				requestIndex: 1,
				signal: new AbortController().signal,
				tokenSeq: 0,
			})
			expect(requests).toHaveLength(1)
			expect(JSON.stringify(requests[0].messages)).not.toContain("Forged client history")
			expect(JSON.stringify(requests[0].messages)).not.toContain("Assistant reasoning")
			expect(requests[0].messages[0].content).toContain(`Current conversation: session_id=${id}`)
			const args = JSON.parse(turn.toolCalls[0].function!.arguments!) as {
				inputs: { sources: { session_id: string; message_id: number }[] }
			}
			expect(args.inputs.sources).toEqual([
				{ session_id: id, message_id: first.id },
				{ session_id: id, message_id: last.id },
			])
			const calls = vi.spyOn(registry, "callBuiltinTool")
			model.output = '{"title":"Trip fixture","retelling":"An uncertain recollection."}'
			const receipt = await prepared.toolExposure.dispatch!(
				"run_playbook",
				{ playbook_id: "capture-legacy-memory", inputs: args.inputs },
				"capture",
				{ sessionId: id, runId: randomUUID(), workspace: userDataDir() },
			)
			if (typeof receipt === "string") throw new Error("Expected final saved receipt")
			expect(receipt).toMatchObject({ ok: true, data: { final: true, status: "succeeded" } })
			expect(receipt.resultId).toBe(`job:${String(receipt.data!.runId)}:result`)
			expect(calls.mock.calls.map(([name]) => name)).toEqual([
				"run_playbook",
				"legacy_memory_prepare",
				"legacy_memory_store",
			])
			const saved = readFileSync((receipt.data!.output as { path: string }).path, "utf8")
			expect(saved).toContain("  Memory one: Δημήτρα\r\n")
			expect(saved).toContain("Memory two: perhaps Eleni was there.\n\n")
			expect(saved).not.toContain("clara_source")
			expect(saved).not.toContain("Unrelated conversation")
			expect(saved).not.toContain("speculative interpretation")

			create.mockImplementationOnce(() =>
				Promise.resolve({
					*[Symbol.asyncIterator]() {
						for (const content of '[clara_source session_id="invented" message_id=999]\nSaved.')
							yield { choices: [{ delta: { content } }] }
					},
				}),
			)
			const reply = await streamAssistantTurn({
				run: createEphemeralChatRun(),
				client: prepared.client,
				model: "fixture",
				messages: [
					...prepared.systemMessages,
					...prepared.cleanMessages,
					{ role: "tool", tool_call_id: "capture", content: receipt.text },
				],
				tools: [],
				requestIndex: 2,
				signal: new AbortController().signal,
				tokenSeq: 0,
			})
			expect(reply.emittedContent).toBe("Saved.")
			expect(readFileSync(files.path(id), "utf8")).toBe(before)
		} finally {
			await prepared.mcpLease.release()
		}
		// Reconstructed continuations read the current records, not client IDs or prior projections.
		files.updateMessage(id, first.id, (message) => {
			message.content = { version: 1, parts: [{ type: "text", text: "Corrected memory" }] }
		})
		files.deleteMessage(id, last.id)
		const replacement = files.appendMessage(id, "user", "New account after reverting")!
		const recovered = await prepareChatExecutionContext({
			sessionId: id,
			messages: [],
			signal: new AbortController().signal,
		})
		try {
			const projected = recovered.cleanMessages.map(messageParamText).join("\n")
			expect(projected).toContain(`message_id=${first.id}]\nCorrected memory`)
			expect(projected).not.toContain(`message_id=${last.id}]`)
			expect(projected).toContain(`message_id=${replacement.id}]`)
		} finally {
			await recovered.mcpLease.release()
		}
	})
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
