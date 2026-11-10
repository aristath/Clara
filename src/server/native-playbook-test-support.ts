import { executionEffect, executionEffectAsync } from "$lib/server/core/execution-client"
import { randomUUID } from "node:crypto"
import { expect, vi } from "vitest"
import { currentUserId } from "$lib/server/core/users"
import type { PlaybookRun, PlaybookRunEvent, WorkItem } from "$lib/server/playbooks/runtime-types"
import { domainQueryAsync } from "$lib/server/core/domain-client"

// Fixture inspection uses the actual retained writer; it never opens a second
// canonical store or provides a transaction callback around native operations.
const read = <T>(method: string, ...args: unknown[]) => executionEffect<T>("playbookRuntime", { method, args })
export const nativeRuntime = {
	getPlaybookRun: (id: string) => read<PlaybookRun | null>("getPlaybookRun", id),
	listPlaybookRunEvents: (id: string, limit = 500) => read<PlaybookRunEvent[]>("listPlaybookRunEvents", id, limit),
	listPlaybookRuns: () => read<PlaybookRun[]>("listPlaybookRuns"),
	getPlaybookStepOutput: (id: string, step: string) => read<string | null>("getPlaybookStepOutput", id, step),
	getPlaybookRunOutput: (id: string) =>
		read<{ stepId: string; label: string; output: string } | null>("getPlaybookRunOutput", id),
	listWorkItems: () => read<WorkItem[]>("listWorkItems"),
	getWorkItem: (id: string) => read<WorkItem | null>("getWorkItem", id),
}

async function manual<T>(command: string, request: Record<string, unknown>): Promise<T> {
	const reply = await domainQueryAsync<T>({
		domain: "playbook-application",
		command,
		callId: randomUUID(),
		user: currentUserId(),
		request,
	})
	if (reply.error) throw Object.assign(new Error(reply.error), { status: reply.status })
	return reply.result
}
export const startManualPlaybookRun = (request: Record<string, unknown>) =>
	manual<{ playbookRunId: string }>("start", request)
export async function cancelManualPlaybookRun(playbookId: string, runId?: string): Promise<boolean> {
	return (await manual<{ cancelled: boolean }>("cancel", { playbookId, runId })).cancelled
}

// Test consumers observe the original native transport, including token frames;
// they do not retain a second replay or decide stream/run state.
const listeners = new Map<string, (line: string) => void>()
export function observeNativePlaybookTransport(id: string, consume: (line: string) => void) {
	listeners.set(id, consume)
	return () => listeners.delete(id)
}
export async function nativePlaybookTransport(args: Record<string, unknown>) {
	const value = await executionEffectAsync("contextProvider", args)
	if (typeof args.line === "string") listeners.get(String(args.id))?.(args.line)
	return value
}

// Seed fixture records through the same retained atomic publication as real
// callers. No JS transaction callback or alternate writer is involved.
export async function publishRuntimeOperations(operations: { method: string; args: unknown[] }[]) {
	const id = randomUUID()
	const call = (command: string, fields = {}) =>
		executionEffectAsync<Record<string, unknown>>("jobProvider", { command, id, ...fields })
	await call("start", {
		input: {
			operation: "tool-effect",
			job: { id, direct: true, owner: { userId: currentUserId() } },
			effect: { kind: "playbook-record", operations },
		},
	})
	let reply!: Record<string, unknown>
	await vi.waitFor(async () => {
		reply = await call("status")
		expect(reply.status).toBe("done")
	})
	try {
		expect(reply.failure).toBeUndefined()
		return reply.value as unknown[]
	} finally {
		await call("ack", { receipt: reply.receipt })
	}
}
