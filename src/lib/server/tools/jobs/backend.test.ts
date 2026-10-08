import { beforeEach, expect, it, vi } from "vitest"
import type { ToolJob } from "./store"
const mocks = vi.hoisted(() => ({ status: vi.fn(), cancel: vi.fn(), process: vi.fn(), call: vi.fn() }))
vi.mock("../../phone-device/commands", () => ({
	phoneDeviceCommandStatus: mocks.status,
	cancelPhoneDeviceCommand: mocks.cancel,
}))
vi.mock("../../integrations/himalaya", () => ({
	himalayaProcessStatus: mocks.process,
	himalayaProcessCancel: mocks.cancel,
}))
vi.mock("../../integrations/mcp", () => ({
	getResolvedMcpTools: () => [{ name: "mcp__sentinel__task_run_get", rawToolName: "task_run_get", handle: {} }],
	callMCPToolByRawName: mocks.call,
}))
vi.mock("../../integrations/mcp-pool", () => ({
	acquireMcpPool: () => Promise.resolve({ handles: () => [], release: () => Promise.resolve() }),
}))
vi.mock("../../core/settings", () => ({ loadSettings: () => Promise.resolve({ mcpServers: [] }) }))
vi.mock("../../core/workspace", () => ({ expandSettings: (v: unknown) => v }))
import { pollExternalJobs } from "./backend"
const signal = new AbortController().signal
function job(external: ToolJob["external"]): ToolJob {
	return {
		id: "job",
		callId: "call",
		name: "action",
		args: {},
		mode: "async",
		owner: { userId: "user", runId: "run", workspace: "/tmp" },
		resources: [],
		dependencies: [],
		status: "pending",
		result: { ok: true, text: "queued", data: { accepted: true } },
		external,
		createdAt: 1,
		updatedAt: 1,
		deliveredAt: null,
	}
}
beforeEach(() => vi.clearAllMocks())
it("waits for every accepted batch item and retains partial successes and failures", async () => {
	mocks.call.mockImplementation((_handle: unknown, _name: unknown, args: { run_id: string }) =>
		Promise.resolve(
			JSON.stringify({
				id: args.run_id,
				status: args.run_id === "bad" ? "error" : "running",
				error: args.run_id === "bad" ? "failed" : null,
			}),
		),
	)
	const batch = job([
		{ kind: "sentinel_run", id: "bad" },
		{ kind: "sentinel_run", id: "good" },
	])
	expect(await pollExternalJobs(batch, signal)).toBeNull()
	expect(mocks.call).toHaveBeenCalledTimes(2)
	mocks.call.mockImplementation((_handle: unknown, _name: unknown, args: { run_id: string }) =>
		Promise.resolve(JSON.stringify({ id: args.run_id, status: args.run_id === "bad" ? "error" : "done" })),
	)
	const result = await pollExternalJobs(batch, signal)
	expect(result).toMatchObject({
		ok: false,
		data: {
			partialOutcome: true,
			accepted: true,
			outcomes: [
				{ id: "bad", status: "error" },
				{ id: "good", status: "done" },
			],
		},
	})
})
it("keeps an accepted action pending when observation temporarily fails", async () => {
	mocks.status.mockImplementation(() => {
		throw new Error("database temporarily busy")
	})
	expect(await pollExternalJobs(job([{ kind: "phone", id: "command" }]), signal)).toBeNull()
})
it("reports missing external handles as uncertain instead of retrying the action", async () => {
	mocks.status.mockReturnValue(null)
	expect(await pollExternalJobs(job([{ kind: "phone", id: "command" }]), signal)).toMatchObject({
		ok: false,
		data: { outcomeUnknown: true },
	})
})
