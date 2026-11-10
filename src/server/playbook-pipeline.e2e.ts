import type { ClaraServerHandle } from "./runtime"
import { randomUUID } from "node:crypto"
import type { ToolPublication } from "$lib/server/tools/types"
import { startTestGoHost } from "./test-go-host"
import { modelTestClient } from "$lib/server/llm/http-test-support"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, expect, it, vi } from "vitest"
import type OpenAI from "openai"

let application: ClaraServerHandle
let front: Awaited<ReturnType<typeof startTestGoHost>>
let root: string
let reasoningLevels = ["low", "medium", "xhigh"]
const requests: OpenAI.Chat.ChatCompletionCreateParamsStreaming[] = []
const publications: ToolPublication[] = []
const invocationRunId = randomUUID()
async function invokeTool(name: string, args: Record<string, unknown>) {
	const { settingsMutation } = await import("$lib/server/core/settings-engine")
	await settingsMutation("save-device", {
		value: await (await import("$lib/server/core/settings")).loadSettings(),
	})
	const { callBuiltinTool } = await import("$lib/server/tools/registry")
	const { currentUserId } = await import("$lib/server/core/users")
	return callBuiltinTool(name, args, {
		invocation: {
			callId: randomUUID(),
			owner: { userId: currentUserId(), runId: invocationRunId, workspace: root },
		},
		publications,
	})
}

beforeAll(async () => {
	root = join(mkdtempSync(join(tmpdir(), "clara-restored-pipeline-")), ".clara")
	mkdirSync(root, { recursive: true })
	const playbookDir = join(root, "playbooks", "select-references")
	mkdirSync(playbookDir, { recursive: true })
	writeFileSync(
		join(playbookDir, "playbook.json"),
		JSON.stringify({ name: "Select references", enabled: false, schedule: null }),
	)
	writeFileSync(
		join(playbookDir, "playbook.js"),
		`
const scene = await run("prepare.mjs", { env: { SCENE: process.env.scene } });
const candidates = await tool("read_file", { path: process.env.candidates });
const selected = await prompt("choose.md", { context: { scene, candidates }, outputType: "json", reasoningEffort: process.env.effort });
process.env.SELECTED = selected;
await run("finish.mjs");
`,
	)
	writeFileSync(join(playbookDir, "prepare.mjs"), "console.log(process.env.SCENE);\n")
	writeFileSync(
		join(playbookDir, "choose.md"),
		"Scene: {{scene}}\nCandidates: {{candidates}}\nReturn the selected IDs as JSON.\n",
	)
	writeFileSync(
		join(playbookDir, "finish.mjs"),
		"console.log(JSON.stringify({ ...JSON.parse(process.env.SELECTED), scene: process.env.scene }));\n",
	)
	writeFileSync(
		join(root, "candidates.json"),
		JSON.stringify({ candidates: ["asset-1", "asset-2"], details: "x".repeat(20_000), end: "complete" }),
	)
	vi.resetModules()
	vi.doMock("$lib/server/core/paths", () => ({
		CLARA_DIR: root,
		SHARED_DIR: join(root, "shared"),
		USERS_DIR: join(root, "users"),
		PLAYBOOKS_DIR: join(root, "playbooks"),
		CLARA_SCOPE_ID: "clara",
		GLOBAL_PLAYBOOK_USER_ID: "clara",
		SHARED_MEMORY_USER_ID: "clara",
	}))
	vi.doMock("$lib/server/core/settings", async () => ({
		...(await vi.importActual<typeof import("$lib/server/core/settings")>("$lib/server/core/settings")),
		loadSettings: () =>
			Promise.resolve({
				llmBaseUrl: nativeFixture.baseURL,
				llmApiKey: nativeFixture.apiKey,
				defaultModel: "fixture",
				songyaBaseUrl: "http://127.0.0.1:1",
				reasoningLevels,
				defaultReasoningEffort: "medium",
				contextSize: 250_000,
				workspace: root,
				mcpServers: [],
			}),
	}))
	const nativeFixture = await modelTestClient((request: OpenAI.Chat.ChatCompletionCreateParamsStreaming) => {
		requests.push(request)
		return Promise.resolve({
			*[Symbol.asyncIterator]() {
				yield { choices: [{ delta: { content: '{"selected":["asset-1","asset-2"]}' } }] }
			},
		})
	}, "file")

	const { startClaraServer } = await import("./runtime")
	front = await startTestGoHost(root)
	application = await startClaraServer({ backgroundServices: false, log: false })
})

afterAll(async () => {
	const failures: unknown[] = []
	for (const close of [
		async () => {
			const { acknowledgeTool } = await import("$lib/server/tools/registry")
			const replies = await Promise.allSettled(
				publications.splice(0).map((publication) => acknowledgeTool(publication)),
			)
			for (const reply of replies) if (reply.status === "rejected") failures.push(reply.reason)
		},
		async () => (await import("$lib/server/playbooks/queue-worker")).stopPlaybookQueue(),
		async () => (await import("$lib/server/integrations/mcp-pool")).shutdownPool(),
		() => front?.close(),
		async () => {
			await application?.close()
			if (root) rmSync(join(root, ".."), { recursive: true, force: true })
		},
	]) {
		try {
			await close()
		} catch (error) {
			failures.push(error)
		}
	}
	vi.doUnmock("$lib/server/core/paths")
	vi.doUnmock("$lib/server/core/settings")
	if (failures.length) throw new AggregateError(failures, "Pipeline fixture cleanup failed")
})

it("runs the original tool-to-script-to-prompt pipeline through the durable playbook queue and returns its last helper output", async () => {
	const { nativeRuntime } = await import("./native-playbook-test-support")
	const { currentUserId } = await import("$lib/server/core/users")
	const list = await invokeTool("list_playbooks", {})
	expect(list).toMatchObject({
		ok: true,
		data: {
			playbooks: expect.arrayContaining([expect.objectContaining({ id: "select-references" })]) as unknown[],
		},
	})
	const accepted = await invokeTool("run_playbook", {
		playbook_id: "select-references",
		inputs: { scene: "writing in a notebook", candidates: join(root, "candidates.json") },
	})
	if (!accepted || typeof accepted === "string" || !accepted.ok) throw new Error("Playbook was not admitted")
	const runId = String(accepted.data?.runId)
	const result = await invokeTool("read_playbook_run", { run_id: runId, wait_seconds: 10 })
	expect(result).toMatchObject({ ok: true, data: { status: "succeeded", final: true } })
	if (!result || typeof result === "string") throw new Error("Playbook output missing")
	expect(result.text).toContain('{"selected":["asset-1","asset-2"],"scene":"writing in a notebook"}')
	expect(nativeRuntime.getPlaybookRun(runId)).toMatchObject({
		runAsUserId: "clara",
		triggeringUserId: currentUserId(),
		inputs: { scene: "writing in a notebook" },
	})
	expect(requests).toHaveLength(1)
	const input = requests[0].messages.find((message) => message.role === "user")?.content
	expect(input).toContain("writing in a notebook")
	expect(input).toContain(readFileSync(join(root, "candidates.json"), "utf8"))
	expect(nativeRuntime.listPlaybookRunEvents(runId)).toEqual(
		expect.arrayContaining([expect.objectContaining({ eventType: "node:complete", stepId: "orchestrator" })]),
	)
}, 15_000)

it("lets a prompt override the run reasoning level and still respects disabled reasoning", async () => {
	try {
		for (const levels of [["low", "medium", "xhigh"], []]) {
			reasoningLevels = levels
			const before = requests.length
			const accepted = await invokeTool("run_playbook", {
				playbook_id: "select-references",
				reasoning_effort: "xhigh",
				inputs: { scene: "Clara writing", candidates: join(root, "candidates.json"), effort: "low" },
			})
			if (!accepted || typeof accepted === "string") throw new Error("Missing run")
			const result = await invokeTool("read_playbook_run", {
				run_id: accepted.data?.runId,
				wait_seconds: 10,
			})
			expect(result).toMatchObject({ ok: true, data: { status: "succeeded" } })
			for (const request of requests.slice(before)) {
				if (levels.length) expect(request.reasoning_effort).toBe("low")
				else expect(request).not.toHaveProperty("reasoning_effort")
			}
		}
	} finally {
		reasoningLevels = ["low", "medium", "xhigh"]
	}
})
