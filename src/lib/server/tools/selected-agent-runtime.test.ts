import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { randomUUID } from "node:crypto"
import { expect, it } from "vitest"
import type OpenAI from "openai"
import { modelTestClient } from "../llm/http-test-support"
import { createAgentToolContext } from "../playbooks/agent-tool-context"
import { acknowledgeTool, callBuiltinTool, type ToolPublication } from "./registry"
import { stopToolJobs } from "./jobs/service"
import { callTestTool } from "./native-tool-test-support"
import { CLARA_DIR } from "../core/paths"
import { domainObservations } from "../core/domain-client"
import { chatStore } from "../chat/file-store"
import { fixtureSession } from "../chat/file-test-support"
import { enableTestCoreEffects, interceptTestCoreEffect, restartTestCoreOwner } from "../../../server/test-core-owner"

it("uses configured reasoning choices and the selected default through the actual model boundary", async () => {
	const requests: OpenAI.Chat.ChatCompletionCreateParamsStreaming[] = []
	const client = await modelTestClient((request) => {
		requests.push(request)
		return {
			*[Symbol.asyncIterator]() {
				yield { choices: [{ delta: { content: "done" } }] }
			},
		}
	})
	const scope = { profile: "playbooks" as const, settings: {} }
	const context = {
		...createAgentToolContext({
			client,
			model: "selected-reasoning-model",
			mcpHandles: [],
			playbookId: "reasoning",
			playbookCwd: process.cwd(),
			toolPermissionScope: scope,
			reasoningEffort: "quick",
			reasoningSettings: { reasoningLevels: ["quick", "deep"], defaultReasoningEffort: "deep" },
		}),
		permissionScope: scope,
	}
	expect(await callTestTool("spawn_clara_agent", { prompt: "Explicit", reasoning_effort: "deep" }, context)).toBe(
		"done",
	)
	expect(await callTestTool("spawn_clara_agent", { prompt: "Selected default" }, context)).toBe("done")
	expect(requests.map((request) => request.reasoning_effort)).toEqual(["deep", "quick"])
	expect(requests.map((request) => request.model)).toEqual(["selected-reasoning-model", "selected-reasoning-model"])
})

it.each(["model", "publication"])(
	"retains the selected agent and child effects across Core loss during %s",
	async (phase) => {
		const directory = mkdtempSync(join(tmpdir(), "clara-agent-facade-"))
		const path = join(directory, "original.txt")
		writeFileSync(path, "Original")
		const sessionId = randomUUID()
		fixtureSession(chatStore(), sessionId)
		const requests: OpenAI.Chat.ChatCompletionCreateParamsStreaming[] = []
		let release!: () => void
		const held = new Promise<void>((resolve) => {
			release = resolve
		})
		let entered = false
		const publications: ToolPublication[] = []
		const client = await modelTestClient((request) => {
			requests.push(request)
			const index = requests.length
			return {
				async *[Symbol.asyncIterator]() {
					if (index === 4 && phase === "model") {
						entered = true
						await held
					}
					const delta =
						index < 4
							? {
									tool_calls: [
										{
											index: 0,
											id: index === 3 ? "list-original" : `child-${index}`,
											function: {
												name: ["write_file", "read_file", "chat_list_files"][index - 1],
												arguments: JSON.stringify(
													index === 1
														? { path, content: "+once", append: true }
														: index === 2
															? { path }
															: {},
												),
											},
										},
									],
								}
							: { content: "Selected result" }
					yield { choices: [{ delta }] }
				},
			}
		})
		const scope = { profile: "playbooks" as const, settings: {}, sessionId }
		const context = {
			...createAgentToolContext({
				client,
				model: "selected-model",
				mcpHandles: [],
				playbookId: "selected-playbook",
				playbookCwd: directory,
				toolPermissionScope: scope,
			}),
			permissionScope: scope,
			invocation: {
				callId: "outer-agent",
				owner: { userId: "user-1", runId: randomUUID(), workspace: directory, sessionId },
			},
			publications,
		}
		if (phase === "publication")
			interceptTestCoreEffect(async (call) => {
				const pending = (call.args as { pending?: { stage?: string } } | undefined)?.pending
				if (!entered && call.action === "domainObservations" && pending?.stage === "playbook-agent-result") {
					entered = true
					await held
				}
			})
		const signal = AbortSignal.timeout(15000)
		let running: ReturnType<typeof callBuiltinTool> | undefined
		try {
			await enableTestCoreEffects(CLARA_DIR)
			running = callBuiltinTool(
				"spawn_clara_agent",
				{ prompt: "Append once, read the file, and answer.", system_prompt: "Selected instructions." },
				{ ...context, signal },
			)
			void running.catch(() => undefined)
			await expect.poll(() => entered, { timeout: 10000 }).toBe(true)
			expect(readFileSync(path, "utf8")).toBe("Original+once")
			expect(requests).toHaveLength(4)
			const { before, after } = await restartTestCoreOwner()
			expect(after).not.toBe(before)
			release()
			const result = await running
			expect(result).toBe("[subagent: 3 tool calls - write_file, read_file, chat_list_files]\n\nSelected result")
			for (const request of requests) {
				expect(request.model).toBe("selected-model")
				expect(JSON.stringify(request.messages)).toContain("Selected instructions.")
			}
			expect(JSON.stringify(requests[3].messages)).toContain("Original+once")
			expect(
				await callBuiltinTool("spawn_clara_agent", { prompt: "Must not replace the accepted task" }, context),
			).toBe(result)
			expect(requests).toHaveLength(4)
			expect(readFileSync(path, "utf8")).toBe("Original+once")
			const childId = `${context.invocation.owner.runId}:outer-agent/list-original`
			expect(domainObservations().active.some((row) => row.callId === childId)).toBe(true)
			await acknowledgeTool(publications[0])
			await acknowledgeTool(publications[0])
			expect(domainObservations().active.some((row) => row.callId === childId)).toBe(false)
			expect(requests).toHaveLength(4)
		} finally {
			release()
			interceptTestCoreEffect()
			await running?.catch(() => undefined)
			try {
				for (const publication of publications) await acknowledgeTool(publication)
			} finally {
				await stopToolJobs()
				rmSync(directory, { recursive: true, force: true })
			}
		}
	},
	20000,
)

it("keeps the selected MCP generation through the actual native producer, Core replacement and root acknowledgement", async () => {
	const { testMcpLease } = await import("../integrations/mcp-test-support")
	const { mcpGenerationIds } = await import("../integrations/mcp-engine")
	const calls: { name: string; arguments: Record<string, unknown> }[] = []
	let replacementCalls = 0
	const handle = {
		name: "selected-public",
		tools: [{ name: "echo", inputSchema: { type: "object", properties: { text: { type: "string" } } } }],
	}
	const source = await testMcpLease(handle, (call) => {
		calls.push(call)
		return "Original selected public result α🐾"
	})
	const selected = source.handles()[0]
	const replacement = await testMcpLease(handle, () => {
		replacementCalls++
		return "Wrong replacement"
	})
	const requests: OpenAI.Chat.ChatCompletionCreateParamsStreaming[] = []
	let release!: () => void
	const held = new Promise<void>((resolve) => {
		release = resolve
	})
	const name = "mcp__selected-public__echo"
	const client = await modelTestClient(async (request) => {
		requests.push(request)
		const index = requests.length
		if (index === 1) await held
		return {
			*[Symbol.asyncIterator]() {
				yield {
					choices: [
						{
							delta:
								index === 1
									? {
											tool_calls: [
												{
													index: 0,
													id: "selected-public-echo",
													function: { name, arguments: '{"text":"original"}' },
												},
											],
										}
									: { content: "Selected public answer" },
						},
					],
				}
			},
		}
	})
	const scope = { profile: "playbooks" as const, settings: {} }
	const publications: ToolPublication[] = []
	const context = {
		...createAgentToolContext({
			client,
			model: "selected-public-model",
			mcpHandles: [selected],
			playbookId: "selected-public",
			playbookCwd: process.cwd(),
			toolPermissionScope: scope,
		}),
		permissionScope: scope,
		invocation: { callId: randomUUID(), owner: { userId: "user-1", runId: randomUUID(), workspace: process.cwd() } },
		publications,
	}
	let running: ReturnType<typeof callBuiltinTool> | undefined
	try {
		await enableTestCoreEffects(CLARA_DIR)
		running = callBuiltinTool(
			"spawn_clara_agent",
			{ prompt: "Call the selected echo tool and answer." },
			{ ...context, signal: AbortSignal.timeout(15000) },
		)
		void running.catch(() => undefined)
		await expect.poll(() => requests.length, { timeout: 10000 }).toBe(1)
		await source.release()
		expect(mcpGenerationIds().has(selected.generation!)).toBe(true)
		await restartTestCoreOwner()
		release()
		const result = await running
		expect(result).toBe(`[subagent: 1 tool calls - ${name}]\n\nSelected public answer`)
		expect(requests).toHaveLength(2)
		expect(JSON.stringify(requests[1].messages)).toContain("Original selected public result α🐾")
		expect(calls).toEqual([{ name: "echo", arguments: { text: "original" } }])
		expect(replacementCalls).toBe(0)
		expect(
			await callBuiltinTool("spawn_clara_agent", { prompt: "Do not replace the accepted task" }, context),
		).toBe(result)
		expect(requests).toHaveLength(2)
		expect(calls).toHaveLength(1)
		expect(mcpGenerationIds().has(selected.generation!)).toBe(true)
		await acknowledgeTool(publications[0])
		await expect.poll(() => mcpGenerationIds().has(selected.generation!), { timeout: 10000 }).toBe(false)
		expect(mcpGenerationIds().has(replacement.handles()[0].generation!)).toBe(true)
	} finally {
		release()
		await running?.catch(() => undefined)
		try {
			for (const publication of publications) await acknowledgeTool(publication)
		} finally {
			await stopToolJobs()
			await source.release()
			await replacement.release()
		}
	}
}, 20000)
