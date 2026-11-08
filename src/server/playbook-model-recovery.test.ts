import { randomUUID } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it, vi } from "vitest"
import { modelTestClient } from "$lib/server/llm/http-test-support"
import { toolContextData } from "$lib/server/tools/native-registry"
import { invokeNativeTool, acknowledgeNativeTool, stopToolJobs } from "$lib/server/tools/jobs/service"
import { restartTestCoreOwner } from "./test-core-owner"

it("keeps fallback tool IDs distinct after replacing Core between model rounds", async () => {
	const directory = mkdtempSync(join(tmpdir(), "clara-model-call-ids-")),
		path = join(directory, "counter")
	let release!: () => void,
		requests = 0
	const held = new Promise<void>((resolve) => {
		release = resolve
	})
	const client = await modelTestClient(async () => {
		const index = ++requests
		if (index === 2) await held
		return {
			*[Symbol.asyncIterator]() {
				const delta =
					index < 3
						? {
								tool_calls: [
									{
										index: 0,
										function: {
											name: "write_file",
											arguments: JSON.stringify({
												path,
												content: index === 1 ? "x" : "y",
												append: true,
											}),
										},
									},
								],
							}
						: { content: "Original missing-ID answer" }
				yield { choices: [{ delta }] }
			},
		}
	})
	const request = {
		name: "spawn_clara_agent",
		callId: randomUUID(),
		args: { prompt: "Append each original piece once, then answer." },
		owner: { userId: "user-1", runId: randomUUID(), profile: "playbooks" as const, workspace: directory },
		resources: [],
		dependencies: [],
		toolContext: toolContextData({
			permissionScope: { profile: "playbooks", settings: {} },
			playbookId: "fallback-model-ids",
			agentRuntime: {
				client,
				model: "selected-model",
				mcpHandles: [],
				playbookCwd: directory,
			},
		}),
	}
	let pending: ReturnType<typeof invokeNativeTool> | undefined
	try {
		pending = invokeNativeTool(request)
		void pending.catch(() => undefined)
		await vi.waitFor(
			() => {
				expect(requests).toBe(2)
				expect(readFileSync(path, "utf8")).toBe("x")
			},
			{ timeout: 10000 },
		)
		const replaced = await restartTestCoreOwner()
		expect(replaced.after).not.toBe(replaced.before)
		release()
		expect(await pending).toContain("Original missing-ID answer")
		expect(readFileSync(path, "utf8")).toBe("xy")
		expect(requests).toBe(3)
		await acknowledgeNativeTool(request)
	} finally {
		release()
		await pending?.catch(() => undefined)
		await stopToolJobs()
		rmSync(directory, { recursive: true, force: true })
	}
}, 20000)
