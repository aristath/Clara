import { randomUUID } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it, vi } from "vitest"
import { acknowledgeNativeTool, invokeNativeTool, stopToolJobs } from "$lib/server/tools/jobs/service"
import { interceptTestCoreEffect, restartTestCoreOwner } from "./test-core-owner"

it("publishes a raw workflow's final result before Core replacement can retire its children", async () => {
	const directory = mkdtempSync(join(tmpdir(), "clara-raw-workflow-"))
	const path = join(directory, "original.txt")
	const request = {
		name: "foreach",
		callId: randomUUID(),
		args: {
			items: ["a", "b"],
			concurrency: 1,
			body: { tool: "write_file", args: { path, content: { $loop: "item" }, append: true } },
		},
		owner: { userId: "user-1", runId: randomUUID(), profile: "playbooks" as const, workspace: directory },
		resources: [],
		dependencies: [],
	}
	let finalized = false
	let release!: () => void
	const released = new Promise<void>((resolve) => {
		release = resolve
	})
	interceptTestCoreEffect(async (packet) => {
		const pending = (packet.args as { pending?: { callId?: string; stage?: string } })?.pending
		if (
			!finalized &&
			pending?.callId === `${request.owner.runId}:${request.callId}` &&
			pending.stage === "workflow-result"
		) {
			finalized = true
			await released
		}
	})
	try {
		const waiting = invokeNativeTool(request)
		void waiting.catch(() => undefined)
		await vi.waitFor(() => expect(finalized).toBe(true), { timeout: 10000 })
		expect(readFileSync(path, "utf8")).toBe("ab")
		await restartTestCoreOwner("SIGTERM")
		release()
		const result = await waiting
		expect(result).toMatchObject({ ok: true, data: { completed: 2 } })
		expect(await invokeNativeTool(request)).toEqual(result)
		expect(readFileSync(path, "utf8")).toBe("ab")
		await acknowledgeNativeTool(request)
	} finally {
		release()
		interceptTestCoreEffect()
		await stopToolJobs()
		rmSync(directory, { recursive: true, force: true })
	}
}, 20_000)
