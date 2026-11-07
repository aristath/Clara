import { afterAll, expect, it, vi } from "vitest"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import type { ExecutionTarget, ExecutionStep } from "./execution-types"
import type { Settings } from "$lib/types/settings"
import { executeExecutionTarget } from "./execution-engine"

const host = vi.hoisted(() => ({ calls: [] as unknown[] }))
vi.mock("../integrations/llm", () => ({ createLLMClient: () => ({}) }))
vi.mock("../integrations/mcp-pool", () => ({
	acquireMcpPool: () => Promise.resolve({ handles: () => [], release: () => Promise.resolve() }),
}))
vi.mock("../core/agent-busy", () => ({
	isAgentBusy: () => false,
	beginAgentWork: () => () => undefined,
	beginAgentWorkWhenIdle: () => Promise.resolve(() => undefined),
}))
vi.mock("./agent-tool-context", () => ({
	createAgentToolContext: () => ({ agentAvailable: true }),
}))
vi.mock("../tools/registry", async (original) => {
	const actual = await original<typeof import("../tools/registry")>()
	return {
		...actual,
		callBuiltinTool: async (...args: Parameters<typeof actual.callBuiltinTool>) => {
			if (args[0] !== "consult_magi") return actual.callBuiltinTool(...args)
			host.calls.push({ kind: "magi", content: args[1].prompt })
			return ' {"magi":true} '
		},
	}
})
vi.mock("./llm-tokens", () => ({
	yieldTokens: async function* (id: string, _client: unknown, _model: string, content: string) {
		host.calls.push({ kind: "prompt", id, content })
		const answer = content === "EMPTY" ? " " : content.includes("APPROVE") ? "yes" : "answer:" + content
		await Promise.resolve()
		yield { type: "node:token", id, text: answer }
		return answer
	},
}))
interface Scenario {
	name: string
	steps: ExecutionStep[]
	initial?: Record<string, string>
	resume?: [string, string][]
	durable?: Record<string, string>
	files?: Record<string, string>
	parallel?: boolean
}
vi.mock("./shell-step", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./shell-step")>()
	return {
		...actual,
		runPreparedShellStep: async (...args: Parameters<typeof actual.runPreparedShellStep>) => {
			const [step] = args
			const result = await actual.runPreparedShellStep(...args)
			host.calls.push({ kind: "shell", step, result })
			return result
		},
	}
})
interface Trace {
	scenario: Scenario
	events: { type: string; loopPath?: string }[]
	calls: { kind: string; content?: string }[]
}
const traces = (
	JSON.parse(readFileSync("packages/playbook-runtime/testdata/execution-events-predecessor.json", "utf8")) as {
		cases: Trace[]
	}
).cases
const root = mkdtempSync(join(tmpdir(), "clara-execution-predecessor-"))
afterAll(() => rmSync(root, { recursive: true, force: true }))
for (const trace of traces)
	it(trace.scenario.name, async () => {
		const scenario = trace.scenario
		const cwd = join(root, scenario.name.replaceAll(" ", "-"))
		mkdirSync(cwd)
		for (const [name, content] of Object.entries(scenario.files ?? {})) writeFileSync(join(cwd, name), content)
		if (scenario.durable) writeFileSync(join(cwd, "state.json"), JSON.stringify(scenario.durable))
		const target: ExecutionTarget = {
			id: "fixture",
			name: "Fixture",
			cwd,
			playbookDir: cwd,
			steps: scenario.steps,
			...(scenario.durable ? { statePath: join(cwd, "state.json") } : {}),
		}
		const settings: Settings = {
			llmBaseUrl: "http://fixture.invalid",
			llmApiKey: "",
			defaultModel: "fixture",
			workspace: cwd,
			contextSize: 0,
			mcpServers: [],
		}
		host.calls = []
		const events = []
		for await (const event of executeExecutionTarget(
			target,
			settings,
			undefined,
			scenario.initial,
			undefined,
			scenario.resume ? { completedOutputs: new Map(scenario.resume) } : undefined,
			{ ignoreAgentIdle: true },
		))
			events.push(event)
		const clean = (v: unknown) => JSON.parse(JSON.stringify(v).replaceAll(cwd, "WORK")) as unknown
		if (scenario.parallel) {
			const byScope = (rows: Trace["events"]) =>
				rows.slice().sort((a, b) => (a.loopPath ?? "").localeCompare(b.loopPath ?? ""))
			expect(byScope(clean(events) as Trace["events"])).toEqual(byScope(trace.events))
			const calls = (rows: Trace["calls"]) =>
				rows.slice().sort((a, b) => (a.content ?? "").localeCompare(b.content ?? ""))
			expect(calls(clean(host.calls) as Trace["calls"])).toEqual(calls(trace.calls))
			const complete = events.findIndex((e) => e.type === "node:complete" && e.id === "each")
			expect(events.every((e, i) => !("loopPath" in e) || i < complete)).toBe(true)
		} else expect(clean({ events, calls: host.calls })).toEqual({ events: trace.events, calls: trace.calls })
	})
