import { randomUUID } from "node:crypto"
import { acquireMcpPool, shutdownPool, type MCPPoolLease } from "$lib/server/integrations/mcp-pool"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { settingsMutation } from "$lib/server/core/settings-engine"
import { getResolvedMcpTools, type MCPClientHandle } from "$lib/server/integrations/mcp"
import { acknowledgeNativeTool, dispatchToolJob, invokeNativeTool, stopToolJobs } from "$lib/server/tools/jobs/service"
import { getToolJobStore } from "$lib/server/tools/jobs/runtime-store"
import { restartTestCoreOwner } from "./test-core-owner"
import { nativeMcpPeer } from "./native-mcp-test-support"

const physical = { complete: false }
let peer: Awaited<ReturnType<typeof nativeMcpPeer>>
let handle: MCPClientHandle
let lease: MCPPoolLease

const accepted = JSON.stringify({ items: [{ id: "original-target" }] })
beforeEach(async () => {
	physical.complete = false
	peer = await nativeMcpPeer(
		"sentinel",
		["task_runs_enqueue", "task_run_get", "task_run_stop"].map((name) => ({
			name,
			inputSchema: { type: "object" },
		})),
		(name) =>
			name === "task_runs_enqueue"
				? accepted
				: JSON.stringify({
						id: "original-target",
						status: physical.complete || name === "task_run_stop" ? "completed" : "running",
					}),
	)
	const config = peer.config
	await settingsMutation("write-device", {
		value: { mcpServers: [config], toolPermissions: { profiles: { playbooks: { default: "allow" } } } },
	})
	lease = await acquireMcpPool([config])
	handle = lease.handles()[0]
})
afterEach(async () => {
	physical.complete = true
	try {
		await stopToolJobs()
		await lease?.release()
		await shutdownPool()
	} finally {
		await peer?.close()
	}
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
		expect(peer.calls.filter((call) => call.name === "task_runs_enqueue")).toHaveLength(1)
	},
	20_000,
)
