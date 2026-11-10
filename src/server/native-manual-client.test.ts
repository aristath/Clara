import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { expect, it, vi } from "vitest"
import { PLAYBOOKS_DIR } from "$lib/server/core/paths"
import { settingsMutation } from "$lib/server/core/settings-engine"
import { executionEffect } from "$lib/server/core/execution-client"
import { domainQueryAsync } from "$lib/server/core/domain-client"
import { startManualPlaybookRun, cancelManualPlaybookRun, nativeRuntime } from "./native-playbook-test-support"

it("uses native admission and cancels only its selected queued run while useful work finishes", async () => {
	const root = mkdtempSync(join(tmpdir(), "clara-native-manual-client-"))
	const directory = join(PLAYBOOKS_DIR, "manual-client")
	mkdirSync(directory, { recursive: true })
	writeFileSync(
		join(directory, "playbook.json"),
		JSON.stringify({ name: "Native manual client", runAs: "caller", cwd: directory }),
	)
	writeFileSync(
		join(directory, "playbook.js"),
		`
const fs=require("node:fs");fs.appendFileSync(playbook.dir+"/accepted","x");
const child=require("node:child_process").spawnSync("/bin/sh",["-c",'while [ ! -f "$1" ]; do /bin/sleep 0.01; done; printf retained',"--",${JSON.stringify(join(root, "continue"))}],{encoding:"utf8"});
await finish({ok:true,text:child.stdout});`,
	)
	let first: string | undefined
	try {
		await settingsMutation("save-device", {
			value: { defaultModel: "controlled-no-model", mcpServers: [], memoryContext: { enabled: false } },
		})
		const inputs = { literal: [true, null, 3, "α🐾"] }
		first = (
			await startManualPlaybookRun({ playbookId: "manual-client", triggeringUserId: "user-1", body: { inputs } })
		).playbookRunId
		await vi.waitFor(() => expect(existsSync(join(directory, "accepted"))).toBe(true))
		const second = (
			await startManualPlaybookRun({
				playbookId: "manual-client",
				triggeringUserId: "user-1",
				queue: true,
				body: { inputs: { cancelled: true } },
			})
		).playbookRunId
		expect(nativeRuntime.getPlaybookRun(first)).toMatchObject({
			runAsUserId: "user-1",
			triggeringUserId: "user-1",
			inputs,
			status: "running",
		})
		expect(await cancelManualPlaybookRun("manual-client", second)).toBe(true)
		expect(nativeRuntime.getPlaybookRun(second)).toMatchObject({
			status: "cancelled",
			error: "Manual playbook run cancelled before start",
		})
		expect(nativeRuntime.getWorkItem(second)?.status).toBe("cancelled")
		expect(nativeRuntime.getWorkItem(first)?.status).toBe("running")
		writeFileSync(join(root, "continue"), "continue")
		await vi.waitFor(() => expect(nativeRuntime.getWorkItem(first!)?.status).toBe("done"))
		expect(nativeRuntime.getPlaybookRun(first)?.status).toBe("succeeded")
		expect(readFileSync(join(directory, "accepted"), "utf8")).toBe("x")
		await vi.waitFor(() =>
			expect(executionEffect<{ runs: unknown[] }>("playbookGuard", { op: "list" }).runs).toEqual([]),
		)
	} finally {
		writeFileSync(join(root, "continue"), "cleanup")
		if (first)
			await vi.waitFor(() =>
				expect(["done", "cancelled", "error"]).toContain(nativeRuntime.getWorkItem(first!)?.status),
			)
		const reply = await domainQueryAsync({ domain: "playbook-queue", command: "stop" })
		expect(reply.error).toBeUndefined()
		rmSync(root, { recursive: true, force: true })
	}
})
