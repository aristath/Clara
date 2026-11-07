import { randomUUID } from "node:crypto"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { settingsMutation } from "$lib/server/core/settings-engine"
import { getResolvedMcpTools, type MCPClientHandle } from "$lib/server/integrations/mcp"
import { acknowledgeNativeTool, dispatchToolJob, invokeNativeTool, stopToolJobs } from "$lib/server/tools/jobs/service"
import { getToolJobStore } from "$lib/server/tools/jobs/runtime-store"
import { restartTestCoreOwner } from "./test-core-owner"

const physical = vi.hoisted(() => ({
	complete: false,
	calls: vi.fn<
		(op: string, fields: { name: string }) => Promise<{ text: string; images: unknown[]; isError: boolean }>
	>(),
	release: vi.fn<() => Promise<void>>(),
}))
const handle: MCPClientHandle = {
	name: "sentinel",
	generation: "original-generation",
	tools: ["task_runs_enqueue", "task_run_get", "task_run_stop"].map((name) => ({
		name,
		inputSchema: { type: "object" },
	})),
}
vi.mock("$lib/server/integrations/mcp-pool", async (original) => {
	const lease = { handles: () => [handle], ensureConnected: () => Promise.resolve(handle), release: physical.release }
	return {
		...(await original<typeof import("$lib/server/integrations/mcp-pool")>()),
		acquireMcpPool: () => Promise.resolve(lease),
		retainMcpGeneration: (generation: string) => {
			expect(generation).toBe(handle.generation)
			return lease
		},
	}
})
vi.mock("$lib/server/integrations/mcp-engine", async (original) => ({
	...(await original<typeof import("$lib/server/integrations/mcp-engine")>()),
	mcpQueryAsync: physical.calls,
}))

const accepted = JSON.stringify({ items: [{ id: "original-target" }] })
beforeEach(async () => {
	physical.complete = false
	vi.clearAllMocks()
	physical.release.mockResolvedValue(undefined)
	physical.calls.mockImplementation((_op: string, fields: { name: string }) =>
		Promise.resolve({
			text:
				fields.name === "task_runs_enqueue"
					? accepted
					: JSON.stringify({
							id: "original-target",
							status: physical.complete ? "completed" : "running",
						}),
			images: [],
			isError: false,
		}),
	)
	await settingsMutation("write-device", {
		value: {
			mcpServers: [{ name: "sentinel", command: "controlled" }],
			toolPermissions: { profiles: { playbooks: { default: "allow" } } },
		},
	})
})
afterEach(async () => {
	physical.complete = true
	await stopToolJobs()
	vi.restoreAllMocks()
})

it.each(["raw", "model"] as const)(
	"preserves the %s caller's external-result boundary",
	async (kind) => {
		const binding = getResolvedMcpTools([handle]).find((tool) => tool.rawToolName === "task_runs_enqueue")!
		const request = {
			name: binding.name,
			args: {},
			callId: randomUUID(),
			owner: { userId: "user-1", runId: randomUUID(), profile: "playbooks" as const, workspace: "/tmp" },
			resources: [],
			dependencies: [],
			toolContext: {
				selectedMcp: {
					serverName: "sentinel",
					rawToolName: "task_runs_enqueue",
					handle,
					definition: binding.definition,
				},
			},
		}
		let returned: unknown
		const waiting = (kind === "raw" ? invokeNativeTool(request) : dispatchToolJob(request)).then((result) => {
			returned = result
			return result
		})
		void waiting.catch(() => undefined)
		await vi.waitFor(
			() =>
				expect(
					getToolJobStore()
						.listMetadata(["pending"])
						.some((job) => job.callId === request.callId),
				).toBe(true),
			{ timeout: 5000 },
		)
		if (kind === "raw") {
			await vi.waitFor(() => expect(returned).toBe(accepted), { timeout: 5000 })
			await restartTestCoreOwner("SIGTERM")
			expect(await invokeNativeTool(request)).toBe(accepted)
			await acknowledgeNativeTool(request)
		} else {
			expect(returned).toBeUndefined()
			physical.complete = true
			expect(await waiting).toMatchObject({ ok: true, text: "External tool execution completed." })
		}
		expect(physical.calls.mock.calls.filter(([, fields]) => fields.name === "task_runs_enqueue")).toHaveLength(1)
	},
	20_000,
)
