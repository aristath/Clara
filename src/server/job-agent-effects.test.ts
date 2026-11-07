import { randomUUID } from "node:crypto"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { jobProviderEffect } from "./job-effects"
import { decodeGoValues } from "$lib/server/core/go-values"
import type { PlaybookAgentEffect } from "./tool-agent-effect"
import type { ToolJob } from "$lib/server/tools/jobs/model"
import type { StreamWithToolsOptions } from "$lib/server/llm/tool-loop"

const physical = vi.hoisted(() => ({ loop: vi.fn(), pin: vi.fn(), ack: vi.fn(), cwd: vi.fn(), definition: vi.fn() }))
vi.mock("$lib/server/llm/tool-loop", () => ({ streamWithTools: physical.loop }))
vi.mock("$lib/server/integrations/mcp-pool", () => ({ retainMcpGeneration: physical.pin }))
vi.mock("$lib/server/tools/jobs/service", () => ({ acknowledgeNativeTool: physical.ack }))
vi.mock("$lib/server/core/workspace", () => ({ resolvePlaybookCwd: physical.cwd }))
vi.mock("$lib/server/playbooks/definitions", () => ({ getPlaybook: physical.definition }))

const job = {
	id: "agent-job",
	name: "spawn_clara_agent",
	callId: "original-call",
	owner: { userId: "user-1", runId: "original-run", workspace: "/original-workspace", profile: "playbooks" },
} as ToolJob
const retained: { id: string; receipt: unknown }[] = []
beforeEach(() => {
	vi.resetAllMocks()
	physical.ack.mockResolvedValue(undefined)
})
afterEach(async () => {
	for (const { id, receipt } of retained.splice(0)) await jobProviderEffect({ command: "ack", id, receipt })
})

function input() {
	const effect: PlaybookAgentEffect & { kind: string } = {
		kind: "playbook-agent",
		prompt: "Literal selected-runtime prompt",
		systemPrompt: "Native prepared instructions",
		temperature: 0.7,
		reasoningEffort: "configured-effort",
		context: {
			playbookId: "original-playbook",
			playbookRunId: "original-playbook-run",
			sessionId: "original-session",
			skills: [],
			agentRuntime: {
				client: { baseURL: "http://selected-model/v1", apiKey: "fixture", priority: "normal" },
				model: "selected-model",
				mcpHandles: [{ name: "selected", generation: "selected-generation", tools: [] }],
				playbookCwd: "/frozen-playbook-cwd",
				reasoningEffort: "parent-effort",
				reasoningSettings: { reasoningLevels: ["configured-effort"] },
			},
		},
		scope: { profile: "playbooks", sessionId: "original-session", settings: {} },
	}
	return { command: "start", id: randomUUID(), input: { operation: "tool-effect", job, effect } }
}

async function completed(request: ReturnType<typeof input>) {
	let reply!: Record<string, unknown>
	await vi.waitFor(async () => {
		reply = decodeGoValues(await jobProviderEffect({ command: "status", id: request.id }))
		expect(reply.status).toBe("done")
	})
	retained.push({ id: request.id, receipt: reply.receipt })
	return reply
}

it("retains selected model work and child publications until the outer caller acknowledges", async () => {
	const release = vi.fn().mockResolvedValue(undefined)
	physical.pin.mockReturnValue({ release })
	physical.definition.mockReturnValue({ cwd: "/other-custom-cwd" })
	physical.cwd.mockReturnValue("/resolved-other-cwd")
	const request = input()
	let finish!: () => void
	const held = new Promise<void>((resolve) => {
		finish = resolve
	})
	const publication = { name: "chat_write_file", callId: "child-call", owner: job.owner }
	physical.loop.mockImplementation(async function* (
		_client,
		_model,
		_prompt,
		_handles,
		options: StreamWithToolsOptions,
	) {
		expect(physical.pin).toHaveBeenCalledExactlyOnceWith("selected-generation")
		const context = options.toolCtx as NonNullable<StreamWithToolsOptions["toolCtx"]> & {
			publications: (typeof publication)[]
			invocation: { callId: string; owner: ToolJob["owner"] }
		}
		expect(context.invocation).toEqual({ callId: job.callId, owner: job.owner })
		expect(context.parentJobId).toBe(job.id)
		expect(context.playbookRunId).toBe("original-playbook-run")
		expect(options.playbookCwdResolver!("original-playbook")).toBe("/frozen-playbook-cwd")
		expect(physical.definition).not.toHaveBeenCalled()
		expect(options.playbookCwdResolver!("other-playbook")).toBe("/resolved-other-cwd")
		expect(physical.cwd).toHaveBeenCalledExactlyOnceWith("other-playbook", "/other-custom-cwd")
		context.publications.push(publication)
		yield { kind: "tool-call", name: "chat_write_file", args: "{}" }
		yield { kind: "tool-call", name: "chat_write_file", args: "{}" }
		await held
		yield { kind: "done", result: "Original α🐾 answer" }
	})
	await jobProviderEffect(request)
	await vi.waitFor(() => expect(physical.loop).toHaveBeenCalledOnce())
	expect(physical.loop).toHaveBeenCalledWith(
		request.input.effect.context.agentRuntime.client,
		"selected-model",
		"Literal selected-runtime prompt",
		request.input.effect.context.agentRuntime.mcpHandles,
		expect.objectContaining({
			systemPrompt: "Native prepared instructions",
			temperature: 0.7,
			reasoningEffort: "configured-effort",
			workspace: "/original-workspace",
			toolPermissionScope: request.input.effect.scope,
		}),
	)
	expect(decodeGoValues(await jobProviderEffect(request)).status).toBe("running")
	expect(physical.loop).toHaveBeenCalledOnce()
	finish()
	const reply = await completed(request)
	expect(reply.value).toEqual({ result: "Original α🐾 answer", toolsSeen: ["chat_write_file", "chat_write_file"] })
	expect(decodeGoValues(await jobProviderEffect(request))).toEqual(reply)
	expect(physical.loop).toHaveBeenCalledOnce()
	expect(physical.ack).not.toHaveBeenCalled()
	expect(release).not.toHaveBeenCalled()
	physical.ack.mockRejectedValueOnce(new Error("Child publication temporarily unavailable"))
	const ack = { command: "ack", id: request.id, receipt: reply.receipt }
	await expect(jobProviderEffect(ack)).rejects.toThrow("Child publication temporarily unavailable")
	expect(decodeGoValues(await jobProviderEffect({ command: "status", id: request.id }))).toEqual(reply)
	expect(release).not.toHaveBeenCalled()
	expect(decodeGoValues(await jobProviderEffect(ack)).status).toBe("missing")
	expect(physical.ack).toHaveBeenNthCalledWith(1, publication)
	expect(physical.ack).toHaveBeenNthCalledWith(2, publication)
	expect(release).toHaveBeenCalledOnce()
})

it("retains already pinned connections when another selected connection is unavailable", async () => {
	const release = vi.fn().mockResolvedValue(undefined)
	physical.pin.mockReturnValueOnce({ release }).mockImplementationOnce(() => {
		throw new Error("Selected connection is temporarily unavailable")
	})
	const request = input()
	request.input.effect.context.agentRuntime.mcpHandles.push({
		name: "second",
		generation: "second-generation",
		tools: [],
	})
	await jobProviderEffect(request)
	const reply = await completed(request)
	expect(reply.failure).toMatchObject({ message: "Selected connection is temporarily unavailable" })
	expect(physical.loop).not.toHaveBeenCalled()
	expect(release).not.toHaveBeenCalled()
	expect(decodeGoValues(await jobProviderEffect(request))).toEqual(reply)
	expect(physical.pin).toHaveBeenCalledTimes(2)
	await jobProviderEffect({ command: "ack", id: request.id, receipt: reply.receipt })
	expect(release).toHaveBeenCalledOnce()
})

it("passes cancellation to the selected model without discarding its physical outcome", async () => {
	const release = vi.fn().mockResolvedValue(undefined)
	physical.pin.mockReturnValue({ release })
	physical.loop.mockImplementation(async function* (
		_client,
		_model,
		_prompt,
		_handles,
		options: StreamWithToolsOptions,
	) {
		await new Promise<void>((resolve) => options.signal!.addEventListener("abort", () => resolve(), { once: true }))
		options.signal!.throwIfAborted()
		yield { kind: "done", result: "Must not complete" }
	})
	const request = input()
	await jobProviderEffect(request)
	await vi.waitFor(() => expect(physical.loop).toHaveBeenCalledOnce())
	await jobProviderEffect({ command: "cancel", id: request.id })
	const reply = await completed(request)
	expect(reply.failure).toMatchObject({ message: "Tool invocation cancelled" })
	expect(decodeGoValues(await jobProviderEffect(request))).toEqual(reply)
	expect(physical.loop).toHaveBeenCalledOnce()
	expect(release).not.toHaveBeenCalled()
	await jobProviderEffect({ command: "ack", id: request.id, receipt: reply.receipt })
	expect(release).toHaveBeenCalledOnce()
})
