import { request } from "node:http"
import { mkdtempSync, existsSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it, vi } from "vitest"
import { forgetTestCoreRoot, openTestCoreRoot, restartTestNativeOwner } from "./test-core-owner"
import type { ToolJob } from "$lib/server/tools/jobs/model"

function query<T>(root: string, fields: Record<string, unknown>, physical = false): Promise<T> {
	return new Promise((resolve, reject) => {
		const call = request(
			{
				socketPath: join(root, physical ? "execution.sock" : "core.sock"),
				path: physical ? "/_clara/effects" : "/_clara/domains",
				method: "POST",
				headers: { "content-type": "application/json", "x-clara-proxy-owner": "1" },
			},
			(response) => {
				let body = ""
				response.setEncoding("utf8")
				response.on("data", (chunk: string) => {
					body += chunk
				})
				response.on("error", reject)
				response.on("end", () => {
					try {
						const reply = JSON.parse(body) as { value: T & { error?: string; result?: T }; error?: string }
						if (response.statusCode !== 200 || reply.error || reply.value.error)
							throw new Error(reply.error ?? reply.value.error ?? body)
						resolve(physical ? reply.value : reply.value.result!)
					} catch (error) {
						reject(error instanceof Error ? error : new Error(String(error)))
					}
				})
			},
		)
		call.on("error", reject)
		call.end(JSON.stringify(physical ? { userId: "user-1", ...fields } : { user: "user-1", ...fields }))
	})
}

it.each([false, true])(
	"does not repeat an accepted shell action after native owner replacement, then healthy work=%s",
	async (healthyWork) => {
		const home = mkdtempSync(join(tmpdir(), "clara-execution-process-")),
			root = join(home, ".clara")
		const counter = join(home, "accepted")
		let host = ""
		const native = <T>(command: string, fields: Record<string, unknown> = {}) =>
			query<T>(root, { domain: "execution-host", command, executionHost: host, ...fields })
		const identity = () => query<{ host: string }>(root, { action: "jobProvider", args: { command: "list" } }, true)
		await import("$lib/server/core/domain-client")
		await openTestCoreRoot(root)
		try {
			host = (await identity()).host
			const originalHost = host
			await native("start")
			const original = await native<ToolJob>("enqueue", {
				input: {
					name: "run_shell",
					args: { command: `printf x >> '${counter}'; sleep 2; printf accepted` },
					callId: "accepted-shell",
					owner: { userId: "user-1", runId: "original-run", profile: "playbooks", workspace: home },
					resources: [],
					dependencies: [],
				},
			})
			await vi.waitFor(() => expect(existsSync(counter)).toBe(true), { timeout: 5000 })
			expect(readFileSync(counter, "utf8")).toBe("x")
			await restartTestNativeOwner("SIGKILL")
			host = (await identity()).host
			expect(host).not.toBe(originalHost)
			const outcome = native<ToolJob>("wait", { id: original.id })
			await native("start")
			const recovered = await outcome
			expect(recovered.status).toBe("unknown")
			expect(recovered.result?.ok).toBe(false)
			expect(recovered.result?.text).toMatch(/unknown|interrupted|inspect/i)
			if (healthyWork) {
				const path = join(home, "healthy.txt")
				const healthy = await native<ToolJob>("dispatch", {
					input: {
						name: "write_file",
						args: { path, content: "Healthy unrelated work" },
						callId: "healthy",
						owner: { userId: "user-1", runId: "healthy-run", profile: "playbooks", workspace: home },
						resources: [],
						dependencies: [],
					},
				})
				expect(healthy.status).toBe("succeeded")
				expect(readFileSync(path, "utf8")).toBe("Healthy unrelated work")
			}
			expect(readFileSync(counter, "utf8")).toBe("x")
		} finally {
			await native("stop")
			forgetTestCoreRoot(root)
			rmSync(home, { recursive: true, force: true })
		}
	},
	30000,
)
