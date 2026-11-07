import { randomUUID } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type OpenAI from "openai"
import { expect, it, vi } from "vitest"
import { modelTestClient } from "$lib/server/llm/http-test-support"
import { llmString } from "$lib/server/llm/strings"
import { domainObservations } from "$lib/server/core/domain-client"
import { toolContextData } from "$lib/server/tools/native-registry"
import { acknowledgeNativeTool, invokeNativeTool, stopToolJobs } from "$lib/server/tools/jobs/service"
import { interceptTestCoreEffect, restartTestCoreOwner } from "./test-core-owner"

it.each(["model", "publication"])(
	"preserves the selected playbook agent across Core replacement during %s",
	async (phase) => {
		const directory = mkdtempSync(join(tmpdir(), "clara-agent-replacement-"))
		const path = join(directory, "accepted.txt")
		let release!: () => void
		const held = new Promise<void>((resolve) => {
			release = resolve
		})
		const requests: OpenAI.Chat.ChatCompletionCreateParamsStreaming[] = []
		const client = await modelTestClient(async (request) => {
			requests.push(request)
			if (requests.length === 3 && phase === "model") await held
			const delta =
				requests.length === 1
					? {
							tool_calls: [
								{
									index: 0,
									id: "accepted-child",
									function: {
										name: "write_file",
										arguments: JSON.stringify({ path, content: "Once α🐾", append: true }),
									},
								},
							],
						}
					: requests.length === 2
						? {
								tool_calls: [
									{
										index: 0,
										id: "list-original",
										function: { name: "chat_list_files", arguments: "{}" },
									},
								],
							}
						: { content: "Original selected answer α🐾." }
			return {
				*[Symbol.asyncIterator]() {
					yield { choices: [{ delta }] }
				},
			}
		})
		const request = {
			name: "spawn_clara_agent",
			callId: randomUUID(),
			args: { prompt: "Append once, then answer.", system_prompt: "Original selected instructions." },
			owner: { userId: "user-1", runId: randomUUID(), profile: "playbooks" as const, workspace: directory },
			resources: [],
			dependencies: [],
			toolContext: toolContextData({
				playbookId: "selected-agent-playbook",
				playbookRunId: "selected-agent-playbook-run",
				permissionScope: { profile: "playbooks", settings: {} },
				agentRuntime: {
					client,
					model: "original-selected-model",
					mcpHandles: [],
					playbookCwd: directory,
					reasoningEffort: "original-effort",
				},
			}),
		}
		const childKey = `${request.owner.runId}:${request.callId}/list-original`
		let published = false
		interceptTestCoreEffect(async (packet) => {
			const pending = (packet.args as { pending?: { callId?: string; stage?: string } })?.pending
			if (
				!published &&
				phase === "publication" &&
				pending?.callId === `${request.owner.runId}:${request.callId}` &&
				pending.stage === "playbook-agent-result"
			) {
				published = true
				await held
			}
		})
		try {
			const waiting = invokeNativeTool(request)
			void waiting.catch(() => undefined)
			await vi.waitFor(
				() => {
					expect(requests).toHaveLength(3)
					if (phase === "publication") expect(published).toBe(true)
				},
				{ timeout: 15000 },
			)
			expect(readFileSync(path, "utf8")).toBe("Once α🐾")
			expect(domainObservations().active.some((row) => row.callId === childKey)).toBe(true)
			await restartTestCoreOwner("SIGTERM")
			release()
			const result = await waiting
			expect(result).toBe(
				llmString("tool_results.subagent.summary", {
					count: 2,
					tools: "write_file, chat_list_files",
					result: "Original selected answer α🐾.",
				}),
			)
			expect(requests).toHaveLength(3)
			for (const sent of requests) {
				expect(sent.model).toBe("original-selected-model")
				expect(sent).toHaveProperty("reasoning_effort", "original-effort")
				expect(JSON.stringify(sent.messages)).toContain("Original selected instructions.")
			}
			expect(readFileSync(path, "utf8")).toBe("Once α🐾")
			expect(await invokeNativeTool(request)).toEqual(result)
			expect(requests).toHaveLength(3)
			expect(readFileSync(path, "utf8")).toBe("Once α🐾")
			expect(domainObservations().active.some((row) => row.callId === childKey)).toBe(true)
			await acknowledgeNativeTool(request)
			expect(domainObservations().active.some((row) => row.callId === childKey)).toBe(false)
		} finally {
			release()
			interceptTestCoreEffect()
			await stopToolJobs()
			rmSync(directory, { recursive: true, force: true })
		}
	},
	30000,
)
