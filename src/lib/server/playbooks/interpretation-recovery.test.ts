import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
const loss = vi.hoisted(() => ({ before: 0, after: 0, calls: 0 }))
const callTool = vi.hoisted(() => vi.fn(() => Promise.resolve({ text: "found", isError: false, images: [] })))
vi.mock("../integrations/mcp-engine", async (original) => {
	const actual = await original<typeof import("../integrations/mcp-engine")>()
	return {
		...actual,
		mcpQueryAsync: (op: string, fields?: Record<string, unknown>, signal?: AbortSignal) =>
			op === "call" ? callTool() : actual.mcpQueryAsync(op, fields, signal),
	}
})
vi.mock("./runtime-files/engine.ts", async (original) => {
	const actual = await original<typeof import("./runtime-files/engine.ts")>()
	const { GoTransportError } = await import("../core/go-engine.ts")
	const query = actual.playbookQuery
	const wrapped = <T>(request: Record<string, unknown>): T => {
		if (request.domain !== "interpretation") return query<T>(request)
		loss.calls++
		if (loss.before-- > 0) throw new GoTransportError("Interpreter disconnected")
		const value = query<T>(request)
		if (loss.after-- > 0) throw new GoTransportError("Interpretation reply lost")
		return value
	}
	return { playbookQuery: Object.assign(wrapped, { async: query.async }) }
})
import { interpretationCall } from "./interpretation-engine.ts"
import { normalizeJsonOutput } from "./step-output.ts"
import { serializePlaybookInputs } from "./input-values.ts"
import { PlaybookFiles } from "./runtime-files/files.ts"
import { buildPlaybookFileStore } from "./runtime-files/store.ts"
import { prepareToolStep, runPreparedToolStep } from "./tool-step.ts"
import { executePlaybook } from "./executor.ts"
import type { MCPClientHandle } from "../integrations/mcp.ts"
import type { PlaybookDefinition, Settings } from "@clara/shared"
let root: string, files: PlaybookFiles, store: ReturnType<typeof buildPlaybookFileStore>
beforeEach(() => {
	callTool.mockClear()
	root = mkdtempSync(join(tmpdir(), "clara-playbook-interpretation-"))
	files = new PlaybookFiles(join(root, "records"))
	store = buildPlaybookFileStore(files)
	store.enqueueWorkItem({ id: "saved", playbookId: "example", scheduleId: "manual", runAsUserId: "user-1" }, 1)
	loss.before = 0
	loss.after = 0
	loss.calls = 0
})
afterEach(() => {
	loss.before = 0
	loss.after = 0
	try {
		files.close()
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})
async function killWorker(signal: NodeJS.Signals = "SIGKILL") {
	const writer = JSON.parse(readFileSync(join(root, "records/writer.json"), "utf8")) as { pid: number }
	process.kill(writer.pid, signal)
	await vi.waitFor(() => expect(() => process.kill(writer.pid, 0)).toThrow(), { timeout: 10_000 })
}
it.each(["SIGKILL", "SIGTERM"] as const)(
	"recovers pure interpretation and shared durable records after %s",
	async (signal) => {
		expect(normalizeJsonOutput("{value:3}")).toBe('{"value":3}')
		await killWorker(signal)
		expect(normalizeJsonOutput("{value:4}")).toBe('{"value":4}')
		expect(store.getWorkItem("saved")?.id).toBe("saved")
		store.enqueueWorkItem({ id: "next", playbookId: "example", scheduleId: "manual", runAsUserId: "user-1" }, 2)
		expect(
			store
				.listWorkItems()
				.map((x) => x.id)
				.sort(),
		).toEqual(["next", "saved"])
	},
	15_000,
)
it("repeats only the calculation when its reply is lost, and executes the tool once", async () => {
	const handles: MCPClientHandle[] = [
		{
			name: "search",
			generation: "search",
			tools: [{ name: "find_items", inputSchema: { type: "object" } }],
		},
	]
	loss.after = 1
	const prepared = prepareToolStep(
		{
			id: "find",
			type: "tool",
			label: "Find",
			config: { tool: "find_items", args: { query: "{{query.output}}", flags: "{{flags.arr.json}}" } },
		},
		new Map([
			["query", "Clara"],
			["flags", '{"arr":[true,null,3]}'],
		]),
		[],
		root,
		"example",
		root,
		() => root,
	)
	expect(loss.calls).toBe(2)
	expect(prepared.args).toEqual({ query: "Clara", flags: [true, null, 3] })
	expect(await runPreparedToolStep(prepared, handles, {})).toBe("found")
	expect(callTool).toHaveBeenCalledOnce()
})
it("continues the real runner without repeating an already completed shell effect", async () => {
	const playbook: PlaybookDefinition = {
		id: "recovery",
		name: "Recovery",
		enabled: false,
		schedule: null,
		cwd: root,
		steps: [
			{
				id: "first",
				type: "shell",
				config: {
					command: `node -e 'require("node:fs").appendFileSync("effect.log","once\\n");process.stdout.write("hello")'`,
				},
			},
			{
				id: "second",
				type: "shell",
				dependsOn: ["first"],
				config: { command: `printf '%s' '{{first.output}} done'` },
			},
		],
	}
	const settings: Settings = {
		llmBaseUrl: "http://127.0.0.1:1/v1",
		llmApiKey: "fixture",
		defaultModel: "fixture",
		contextSize: 0,
		workspace: root,
		mcpServers: [],
	}
	const complete: string[] = []
	for await (const event of executePlaybook(playbook, settings, undefined, undefined, undefined, undefined, {
		ignoreAgentIdle: true,
	})) {
		expect(event.type).not.toBe("node:error")
		if (event.type === "node:complete") {
			complete.push(event.output)
			if (event.id === "first") await killWorker()
		}
	}
	expect(complete).toEqual(["hello", "hello done"])
	expect(readFileSync(join(root, "effect.log"), "utf8")).toBe("once\n")
	expect(store.getWorkItem("saved")?.id).toBe("saved")
})
it("releases callers after persistent outage and leaves empty inputs independent of the worker", () => {
	loss.before = 100
	expect(serializePlaybookInputs(undefined)).toBeUndefined()
	expect(() => interpretationCall("yes-no", ["yes"])).toThrow("Interpreter disconnected")
	expect(loss.calls).toBe(2)
})

it("keeps returned undefined fields distinct from null and empty objects", () => {
	const definition = interpretationCall<{ steps: { concurrency?: number }[] }>("validate", [
		{
			id: "absence",
			name: "Absence",
			enabled: false,
			steps: [{ id: "loop", type: "loop", itemsFrom: "items.json", body: [] }],
		},
	])
	expect(Object.hasOwn(definition.steps[0], "concurrency")).toBe(true)
	expect(definition.steps[0].concurrency).toBeUndefined()
	const prepared = prepareToolStep(
		{
			id: "call",
			type: "tool",
			label: "Call",
			config: { tool: "find_items", args: { absent: undefined, nil: null, zero: 0, flag: false, empty: {} } },
		},
		new Map(),
		[],
		root,
		"example",
		root,
		() => root,
	)
	expect(Object.hasOwn(prepared.args, "absent")).toBe(true)
	expect(prepared.args).toStrictEqual({ absent: undefined, nil: null, zero: 0, flag: false, empty: {} })
})
