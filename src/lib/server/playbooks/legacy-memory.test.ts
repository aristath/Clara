import { serializePlaybookInputs, type PlaybookInputs } from "@clara/shared"
import { existsSync, readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { randomUUID } from "node:crypto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { runOrchestrator, type OrchestratorCheckpoint, type OrchestratorRuntime } from "./orchestrator-runner"
import { createStepControl } from "./step-control"
import { decodePlaybookResult } from "./result"
import { folderToPlaybookDefinition } from "./loader"
import { getPlaybook } from "./definitions"
import { chatStore } from "../chat/file-store.ts"
import { runWithUserContext, userDataDir } from "../core/users.ts"
import { legacyMemoriesDirectory, memoryId } from "../legacy/store.ts"
import { markdownMemoryEngine } from "../memory/markdown-config"
import type { ToolResult } from "../tools/types"
import { getBuiltinToolCatalog } from "../tools/registry"
import type OpenAI from "openai"
import { prepareChatExecutionContext } from "../chat/context"
import { streamAssistantTurn } from "../chat/assistant-turn"
import { createEphemeralChatRun } from "../chat/run-state"
import { messageParamText } from "../chat/messages"

const model = vi.hoisted(() => ({ calls: vi.fn() }))
vi.mock("./llm-tokens", () => ({
	yieldTokens: (...args: unknown[]) => {
		model.calls(...args)
		throw new Error("Capture must not call an LLM")
	},
}))

beforeEach(async () => {
	const settings = await import("../core/settings")
	vi.spyOn(settings, "loadSettings").mockResolvedValue({ memoryStore: { backend: "markdown" } } as never)
})

const playbookDir = join(process.cwd(), "data", "playbooks", "capture-legacy-memory")
afterEach(() => {
	expect(model.calls).not.toHaveBeenCalled()
	model.calls.mockClear()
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
	it.each([undefined, "mem0"] as const)(
		"refuses capture without Markdown selection (%s), without falling back to the original writer",
		async (backend) => {
			const settings = await import("../core/settings")
			vi.spyOn(settings, "loadSettings").mockResolvedValue({ memoryStore: { backend } } as never)
			const runId = randomUUID()
			await expect(
				capture(
					{ account: "Original account", metadata: { title: "Example", memory: "A standalone memory." } },
					runId,
				),
			).rejects.toThrow("Select Markdown files in Settings > Memory")
			expect(existsSync(join(legacyMemoriesDirectory(), `${memoryId(runId)}.md`))).toBe(false)
			expect(existsSync(join(userDataDir(), "legacy", "memory-engine", "records", `${memoryId(runId)}.md`))).toBe(
				false,
			)
		},
	)

	it("saves completed content with no inference through the selected Markdown backend", async () => {
		const settings = await import("../core/settings")
		vi.spyOn(settings, "loadSettings").mockResolvedValue({ memoryStore: { backend: "markdown" } } as never)
		const id = randomUUID(),
			account = "  Ένα καλοκαίρι με τη Μαίρη.\r\n"
		const inputs = {
			account,
			metadata: {
				title: "A summer",
				memory: "John recalls a summer with Mary.",
				people: ["John", "Mary"],
			},
		}
		const receipt = await capture(inputs, id)
		expect(receipt.data).toMatchObject({ id: memoryId(id), replayed: false })
		expect(receipt.data!.path).toContain("/legacy/memory-engine/records/")
		expect(readFileSync(receipt.data!.path as string, "utf8")).toContain(`\n${account}\n`)
		expect(existsSync(join(legacyMemoriesDirectory(), `${memoryId(id)}.md`))).toBe(false)
		expect((await capture(inputs, id)).data).toMatchObject({ id: memoryId(id), replayed: true })
	})
	it("passes structured context and completed content verbatim through the deterministic wrapper", async () => {
		const files = chatStore(),
			id = randomUUID()
		files.create({
			format: 1,
			id,
			name: "Contextual capture",
			name_source: "manual",
			created_at: 1,
			updated_at: 1,
			agent_id: null,
			archived_at: null,
			meta: {},
		})
		const context = files.appendMessage(id, "user", "Mary and I attended a library workshop.")!
		const original = files.appendMessage(id, "user", "Είδα το βιβλίο και σκέφτηκα ότι ήταν χρήσιμο.")!
		const memory =
			"John saw Mary’s book recommendation at a library workshop and thought it looked useful. He keeps ~/literal and @/literal as quoted notes."
		const receipt = await capture({
			sources: [{ session_id: id, message_id: original.id }],
			context_sources: [{ session_id: id, message_id: context.id }],
			metadata: { title: "Book recommendation", memory, people: ["John", "Mary"], tags: ["library"] },
		})
		const saved = readFileSync(receipt.data!.path as string, "utf8")
		expect(saved).toContain(`## Memory\n\n${memory}`)
		expect(saved).toContain("Είδα το βιβλίο και σκέφτηκα ότι ήταν χρήσιμο.")
		expect(saved).toContain(`User message ${context.id}, part 0, conversation ${id}.`)
		expect(saved).not.toContain("Mary and I attended a library workshop.")
	})

	it("uses references from the actual chat request to capture originals without looking up IDs", async () => {
		const settings = await import("../core/settings")
		const llm = await import("../integrations/llm")
		const memory = await import("../memory/context")
		const registry = await import("../tools/registry")
		vi.spyOn(settings, "loadSettings").mockResolvedValue({
			memoryStore: { backend: "markdown" },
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
			parts: [{ type: "text", text: "  Memory one: Μαίρη\r\n", source: "speech" }],
		})!
		files.appendMessage(id, "assistant", "<think>Assistant reasoning</think>A speculative interpretation")
		files.appendMessage(id, "user", "Unrelated conversation")
		const last = files.appendMessage(id, "user", "Memory two: perhaps John was there.\n\n")!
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
													inputs: {
														sources,
														metadata: {
															title: "Trip fixture",
															memory: "John recalls a trip with Mary; John may have joined.",
														},
													},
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
			expect(saved).toContain("  Memory one: Μαίρη\r\n")
			expect(saved).toContain("Memory two: perhaps John was there.\n\n")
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
		const first = files.appendMessage(id, "user", "  I went with Mary.\r\n")!
		files.appendMessage(id, "assistant", "<think>Invented reasoning</think> Assistant conclusion")
		files.appendMessage(id, "user", "Unrelated discussion")
		const last = files.appendMessage(id, "user", "Perhaps John came too; I don't remember.")!
		const result = await capture({
			metadata: {
				title: "A trip",
				memory: "John recalls a trip with Mary; he is unsure whether John joined.",
				people: ["John", "Mary", "John"],
			},
			sources: JSON.stringify([
				{ session_id: id, message_id: first.id },
				{ session_id: id, message_id: last.id },
			]),
		})
		expect(result.ok).toBe(true)
		const path = result.data!.path as string
		expect(existsSync(path)).toBe(true)
		const content = readFileSync(path, "utf8")
		expect(content).toContain("  I went with Mary.\r\n")
		expect(content).toContain("Perhaps John came too; I don't remember.")
		expect(content).not.toContain("Invented reasoning")
		expect(content).not.toContain("Unrelated discussion")
		expect(result.artifacts?.[0]).toMatchObject({ type: "memory", path, id: result.data!.id })
		expect(result.text).toContain(path)
	})
	it("does not allow supplied metadata to choose originals, identity, or destination", async () => {
		const runId = randomUUID()
		await expect(
			capture(
				{
					account: "Original",
					metadata: {
						title: "Memory",
						memory: "A standalone memory.",
						accounts: [{ text: "Rewritten" }],
						capture_id: "other",
						path: "/tmp/injected",
					},
				},
				runId,
			),
		).rejects.toThrow(/Unknown metadata field/)
		expect(existsSync(join(legacyMemoriesDirectory(), `${memoryId(runId)}.md`))).toBe(false)
	})
	it("recovers after persistence but before checkpoint acknowledgment without repeating model work or writing twice", async () => {
		const runId = randomUUID(),
			cache = new Map<string, string>()
		let crash = true
		const checkpoint: OrchestratorCheckpoint = {
			get: (key) => cache.get(key),
			set: (key, value) => {
				if (key === "call:1" && crash) {
					crash = false
					return Promise.reject(new Error("Crash after storage"))
				}
				cache.set(key, value)
				return Promise.resolve()
			},
		}
		const inputs = {
			account: "  Exact source\n",
			metadata: { title: "Original title", memory: "John remembers the exact source." },
		}
		await expect(capture(inputs, runId, checkpoint)).rejects.toThrow(/Crash after storage/)
		const path = join(
			markdownMemoryEngine({ memoryStore: { backend: "markdown" } } as never, "legacy").root,
			"records",
			`${memoryId(runId)}.md`,
		)
		const savedBeforeRecovery = readFileSync(path, "utf8")
		const receipt = await capture(inputs, runId, checkpoint)
		expect(receipt.data).toMatchObject({ id: memoryId(runId), title: "Original title", replayed: true })
		expect(readFileSync(path, "utf8")).toBe(savedBeforeRecovery)
		expect(
			readdirSync(
				join(markdownMemoryEngine({ memoryStore: { backend: "markdown" } } as never, "legacy").root, "records"),
			).filter((name) => name.startsWith(memoryId(runId))),
		).toHaveLength(1)
		await capture(inputs, runId, checkpoint)
	})
	it("saves identical accounts from separate runs and routes each user to their own collection", async () => {
		const runId = randomUUID()
		const one = await runWithUserContext("legacy-caller-one", () =>
			capture(
				{
					account: "Same words",
					metadata: { title: "Shared recollection", memory: "A standalone recollection." },
				},
				runId,
			),
		)
		const two = await runWithUserContext("legacy-caller-two", () =>
			capture(
				{
					account: "Same words",
					metadata: { title: "Shared recollection", memory: "A standalone recollection." },
				},
				runId,
			),
		)
		expect(one.data!.path).toContain("/users/legacy-caller-one/legacy/memory-engine/records/")
		expect(two.data!.path).toContain("/users/legacy-caller-two/legacy/memory-engine/records/")
		expect(two.data!.id).not.toBe(one.data!.id)
		const three = await runWithUserContext("legacy-caller-one", () =>
			capture({
				account: "Same words",
				metadata: { title: "Shared recollection", memory: "A standalone recollection." },
			}),
		)
		expect(three.data!.id).not.toBe(one.data!.id)
	})
	it("fails clearly for absent content, obsolete retelling payloads, non-durable runs, invalid metadata, and denied storage", async () => {
		await expect(capture({ account: "X" })).rejects.toThrow(/metadata.*standalone memory/)
		const inputs = { account: "X", metadata: { title: "X", memory: "A standalone memory." } }
		await expect(capture({ metadata: inputs.metadata })).rejects.toThrow(/account/)
		await expect(capture(inputs, randomUUID(), undefined, {}, false)).rejects.toThrow(/durable/)
		await expect(capture({ ...inputs, metadata: { title: "X", retelling: "Obsolete" } })).rejects.toThrow(
			/Unknown metadata field/,
		)
		await expect(capture({ ...inputs, metadata: { title: "X" } })).rejects.toThrow(/metadata.memory/)
		await expect(capture({ ...inputs, metadata: { title: "X", memory: "Η Μαίρη." } })).rejects.toThrow(
			/Greek script/,
		)
		const runId = randomUUID()
		await expect(
			capture(inputs, runId, undefined, {
				toolPermissions: {
					profiles: { playbooks: { default: "allow", tools: { legacy_memory_store: "deny" } } },
				},
			} as never),
		).rejects.toThrow(/denied for Playbooks/)
		expect(existsSync(join(legacyMemoriesDirectory(), `${memoryId(runId)}.md`))).toBe(false)
	})
})
