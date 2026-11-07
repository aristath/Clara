import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterAll, expect, it, vi } from "vitest"
import { modelTestClient } from "../llm/http-test-support"
import { createAgentToolContext } from "../playbooks/agent-tool-context"
import { acknowledgeTool, callBuiltinTool, type ToolPublication } from "./registry"
import { stopToolJobs } from "./jobs/service"
import { CLARA_DIR } from "../core/paths"
import { domainObservations } from "../core/domain-client"
import { enableTestCoreEffects, interceptTestCoreEffect, restartTestCoreOwner } from "../../../server/test-core-owner"
import { randomUUID } from "node:crypto"

const fixture = vi.hoisted(() => ({ app: "" }))
vi.mock("../core/app-root", async () => {
	const fs = await vi.importActual<typeof import("node:fs")>("node:fs")
	const os = await vi.importActual<typeof import("node:os")>("node:os")
	const path = await import("node:path")
	fixture.app = fs.mkdtempSync(path.join(os.tmpdir(), "clara-agent-summary-app-"))
	try {
		fs.cpSync(path.resolve("data"), path.join(fixture.app, "data"), { recursive: true })
		for (const name of [".bin", "scripts"]) fs.symlinkSync(path.resolve(name), path.join(fixture.app, name), "dir")
	} catch (error) {
		fs.rmSync(fixture.app, { recursive: true, force: true })
		throw error
	}
	return { appRoot: () => fixture.app }
})
afterAll(() => rmSync(fixture.app, { recursive: true, force: true }))

it("repairs summary presentation after Core loss without repeating the selected model or child tool", async () => {
	const path = join(fixture.app, "selected-result.txt")
	writeFileSync(path, "Original")
	let requests = 0
	const client = await modelTestClient(() => {
		requests++
		const index = requests
		return {
			*[Symbol.asyncIterator]() {
				yield {
					choices: [
						{
							delta:
								index === 1
									? {
											tool_calls: [
												{
													index: 0,
													id: "summary-child",
													function: {
														name: "write_file",
														arguments: JSON.stringify({
															path,
															content: "+once",
															append: true,
														}),
													},
												},
											],
										}
									: { content: "Accepted selected answer" },
						},
					],
				}
			},
		}
	})
	const scope = { profile: "playbooks" as const, settings: {} }
	const publications: ToolPublication[] = []
	const context = {
		...createAgentToolContext({
			client,
			model: "summary-selected-model",
			mcpHandles: [],
			playbookId: "summary-repair",
			playbookCwd: fixture.app,
			toolPermissionScope: scope,
		}),
		permissionScope: scope,
		invocation: { callId: randomUUID(), owner: { userId: "user-1", runId: randomUUID(), workspace: fixture.app } },
		publications,
	}
	const strings = join(fixture.app, "data/llm-strings.json")
	let held = false
	let restored = false
	interceptTestCoreEffect((call) => {
		const pending = (call.args as { pending?: { stage?: string; providerResult?: unknown } } | undefined)?.pending
		if (!held && call.action === "domainObservations" && pending?.stage === "playbook-agent-result") {
			expect(pending.providerResult).toMatchObject({
				result: "Accepted selected answer",
				toolsSeen: ["write_file"],
			})
			renameSync(strings, strings + ".held")
			held = true
		}
		return Promise.resolve()
	})
	let running: ReturnType<typeof callBuiltinTool> | undefined
	try {
		await enableTestCoreEffects(CLARA_DIR)
		running = callBuiltinTool(
			"spawn_clara_agent",
			{ prompt: "Append once to the selected file and answer." },
			{ ...context, signal: AbortSignal.timeout(15000) },
		)
		void running.catch(() => undefined)
		await expect
			.poll(() => held && domainObservations().active.some((row) => row.stage === "playbook-agent-result"), {
				timeout: 10000,
			})
			.toBe(true)
		expect(requests).toBe(2)
		expect(readFileSync(path, "utf8")).toBe("Original+once")
		await restartTestCoreOwner()
		expect(requests).toBe(2)
		renameSync(strings + ".held", strings)
		restored = true
		const result = await running
		expect(result).toBe("[subagent: 1 tool calls - write_file]\n\nAccepted selected answer")
		expect(
			await callBuiltinTool("spawn_clara_agent", { prompt: "Do not replace the accepted answer" }, context),
		).toBe(result)
		expect(requests).toBe(2)
		expect(readFileSync(path, "utf8")).toBe("Original+once")
		await acknowledgeTool(publications[0])
	} finally {
		if (held && !restored) renameSync(strings + ".held", strings)
		interceptTestCoreEffect()
		await running?.catch(() => undefined)
		try {
			for (const publication of publications) await acknowledgeTool(publication)
		} finally {
			await stopToolJobs()
		}
	}
}, 20000)
