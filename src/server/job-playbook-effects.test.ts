import { randomUUID } from "node:crypto"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { jobProviderEffect } from "./job-effects"
import { decodeGoValues } from "$lib/server/core/go-values"
import { RuntimeShutdownError } from "$lib/server/core/shutdown"
import { toolPlaybookEffect } from "./tool-playbook-effect"
import type { ToolJob } from "$lib/server/tools/jobs/model"
import type { Settings } from "$lib/types/settings"

const physical = vi.hoisted(() => ({
	get: vi.fn(),
	output: vi.fn(),
	start: vi.fn(),
	cancel: vi.fn(),
	nested: vi.fn(),
}))
vi.mock("$lib/server/core/app-store", () => ({
	getAppHandle: () => ({ getPlaybookRun: physical.get, getPlaybookRunOutput: physical.output }),
}))
vi.mock("$lib/server/playbooks/manual-runs", () => ({
	startManualPlaybookRun: physical.start,
	cancelManualPlaybookRun: physical.cancel,
}))
vi.mock("$lib/server/playbooks/nested-playbook", () => ({ runNestedPlaybook: physical.nested }))

const job = {
	id: "accepted-job",
	callId: "original-call",
	owner: { userId: "user-1", sessionId: "chat", runId: "original-run", profile: "chat", workspace: "/tmp" },
} as ToolJob
const settings = { defaultModel: "configured-model" } as unknown as Settings
const effect = {
	kind: "tool-playbook",
	playbookId: "generate-clara-image",
	inputs: { operation: "edit", prompt: "literal prompt" },
	settings,
	scope: { profile: "chat" as const, sessionId: "chat", settings },
}
const output = { stepId: "render", label: "Saved image", output: "uninterpreted raw output" }
const retained: { id: string; receipt: unknown }[] = []
beforeEach(() => {
	vi.resetAllMocks()
	physical.start.mockResolvedValue({ playbookRunId: job.id })
	physical.output.mockReturnValue(output)
})
afterEach(async () => {
	for (const { id, receipt } of retained.splice(0)) await jobProviderEffect({ command: "ack", id, receipt })
})

it.each(["succeeded", "failed", "cancelled", "interrupted"])(
	"retains the exact manual %s outcome under the original job identity",
	async (status) => {
		const run = { id: job.id, playbookId: effect.playbookId, title: "Original title", status, error: "raw error" }
		physical.get.mockImplementation((id: string) => (id === job.id ? run : null))
		const id = randomUUID()
		const request = { command: "start", id, input: { operation: "tool-effect", job, effect } }
		await jobProviderEffect(request)
		let reply!: Record<string, unknown>
		await vi.waitFor(async () => {
			reply = decodeGoValues(await jobProviderEffect({ command: "status", id }))
			expect(reply.status).toBe("done")
		})
		retained.push({ id, receipt: reply.receipt })
		expect(reply.value).toEqual({ run, output, waitedMs: expect.any(Number) as number })
		expect(physical.start).toHaveBeenCalledExactlyOnceWith({
			playbookId: effect.playbookId,
			runId: job.id,
			triggeringUserId: "user-1",
			body: { inputs: effect.inputs },
			queue: true,
		})
		expect(physical.nested).not.toHaveBeenCalled()
		expect(physical.cancel).not.toHaveBeenCalled()
		physical.get.mockImplementation(() => {
			throw new Error("Source unavailable after accepted outcome")
		})
		expect(decodeGoValues(await jobProviderEffect(request))).toEqual(reply)
		expect(physical.start).toHaveBeenCalledOnce()
	},
)

it.each([false, true])("uses the existing nested runner with explicit parent=%s", async (explicit) => {
	const parentId = explicit ? "explicit-parent" : job.owner.runId
	physical.get.mockImplementation((id: string) => (id === parentId ? { id, playbookId: "parent-playbook" } : null))
	physical.nested.mockResolvedValue(output.output)
	const controller = new AbortController()
	const request = { ...job, owner: { ...job.owner, ...(explicit ? { playbookRunId: parentId } : {}) } }
	expect(await toolPlaybookEffect(effect, request, controller.signal)).toEqual({ output: output.output })
	expect(physical.nested).toHaveBeenCalledExactlyOnceWith({
		parentRunId: parentId,
		callId: job.id,
		toolJobId: job.id,
		playbookId: effect.playbookId,
		inputs: effect.inputs,
		settings,
		toolPermissionScope: effect.scope,
		stack: ["parent-playbook"],
		signal: controller.signal,
		onEvent: expect.any(Function) as (event: unknown) => void,
	})
	expect(physical.start).not.toHaveBeenCalled()
})

it.each([false, true])("keeps cancellation scoped to its accepted run, shutdown=%s", async (shutdown) => {
	physical.get.mockImplementation((id: string) => (id === job.id ? { id, status: "running" } : null))
	const controller = new AbortController()
	const removed = vi.spyOn(controller.signal, "removeEventListener")
	const reason = shutdown ? new RuntimeShutdownError() : new Error("User cancelled")
	const running = toolPlaybookEffect(effect, job, controller.signal)
	const rejected = expect(running).rejects.toMatchObject({ name: "AbortError", code: "ABORT_ERR", cause: reason })
	await vi.waitFor(() => expect(physical.get).toHaveBeenCalledWith(job.id))
	controller.abort(reason)
	await rejected
	if (shutdown) expect(physical.cancel).not.toHaveBeenCalled()
	else expect(physical.cancel).toHaveBeenCalledExactlyOnceWith(effect.playbookId, job.id)
	expect(removed).toHaveBeenCalledWith("abort", expect.any(Function))
})

it("prefers the proven saved output when cancellation races with completion", async () => {
	const run = { id: job.id, status: "running" }
	physical.get.mockImplementation((id: string) => (id === job.id ? run : null))
	const controller = new AbortController()
	const running = toolPlaybookEffect(effect, job, controller.signal)
	await vi.waitFor(() => expect(physical.get).toHaveBeenCalledWith(job.id))
	run.status = "succeeded"
	controller.abort(new Error("User cancelled"))
	expect(await running).toEqual({ run, output, waitedMs: expect.any(Number) as number })
	expect(physical.start).toHaveBeenCalledOnce()
})

it("does not admit work for an already cancelled invocation", async () => {
	const controller = new AbortController()
	controller.abort(new Error("Already cancelled"))
	await expect(toolPlaybookEffect(effect, job, controller.signal)).rejects.toThrow("Already cancelled")
	expect(physical.get).not.toHaveBeenCalled()
	expect(physical.start).not.toHaveBeenCalled()
	expect(physical.nested).not.toHaveBeenCalled()
})
