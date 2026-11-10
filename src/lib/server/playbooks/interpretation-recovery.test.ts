import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { randomUUID } from "node:crypto"
import { executionEffect } from "../core/execution-client"
import { publishRuntimeOperations } from "../../../server/native-playbook-test-support"
import { restartTestCoreOwner } from "../../../server/test-core-owner"
import type { WorkItem } from "./runtime-types"
const loss = vi.hoisted(() => ({ before: 0, after: 0, calls: 0 }))
const callTool = vi.fn(() => "found")
vi.mock("../core/domain-client.ts", async (original) => {
	const actual = await original<typeof import("../core/domain-client.ts")>()
	const { GoTransportError } = await import("../core/go-engine.ts")
	const query = actual.domainTransport
	const wrapped = <T>(request: Record<string, unknown>): T => {
		if (request.domain !== "playbook-interpretation") return query<T>(request)
		loss.calls++
		if (loss.before-- > 0) throw new GoTransportError("Interpreter disconnected")
		const value = query<T>(request)
		if (loss.after-- > 0) throw new GoTransportError("Interpretation reply lost")
		return value
	}
	return {
		...actual,
		get executionHostIdentity() {
			return actual.executionHostIdentity
		},
		domainTransport: Object.assign(wrapped, { async: query.async }),
	}
})
import { interpretationCall } from "./interpretation-engine.ts"
import { serializePlaybookInputs } from "./input-values.ts"
import { callTool as invokeTool } from "../tools/registry"
import { testMcpLease } from "../integrations/mcp-test-support"
import { testToolContext } from "../tools/native-tool-test-support"
let prefix: string
const id = (name: string) => `${prefix}:${name}`
const read = <T>(method: string, ...args: unknown[]) => executionEffect<T>("playbookRuntime", { method, args })
const enqueue = (name: string, now: number) =>
	publishRuntimeOperations([
		{
			method: "enqueueWorkItem",
			args: [{ id: id(name), playbookId: "example", scheduleId: "manual", runAsUserId: "user-1" }, now],
		},
	])
beforeEach(async () => {
	callTool.mockClear()
	prefix = randomUUID()
	await enqueue("saved", 1)
	loss.before = 0
	loss.after = 0
	loss.calls = 0
})
afterEach(() => {
	loss.before = 0
	loss.after = 0
})
it.each(["SIGKILL", "SIGTERM"] as const)(
	"recovers pure interpretation and retained native records after Core %s",
	async (signal) => {
		expect(interpretationCall<string>("output", ["{value:3}"])).toBe('{"value":3}')
		await restartTestCoreOwner(signal)
		expect(interpretationCall<string>("output", ["{value:4}"])).toBe('{"value":4}')
		expect(read<WorkItem>("getWorkItem", id("saved")).id).toBe(id("saved"))
		await enqueue("next", 2)
		expect(
			read<WorkItem[]>("listWorkItems")
				.filter((x) => x.id.startsWith(prefix + ":"))
				.map((x) => x.id.slice(prefix.length + 1))
				.sort(),
		).toEqual(["next", "saved"])
	},
	15_000,
)
it("repeats only the calculation when its reply is lost, and executes the tool once", async () => {
	const pool = await testMcpLease(
		{
			name: "search",
			tools: [{ name: "find_items", inputSchema: { type: "object" } }],
		},
		callTool,
	)
	const handles = pool.handles()
	loss.after = 1
	const prepared = interpretationCall<{ toolName: string; args: Record<string, unknown> }>("tool-input", [
		{
			id: "find",
			type: "tool",
			label: "Find",
			config: { tool: "find_items", args: { query: "{{query.output}}", flags: "{{flags.arr.json}}" } },
		},
		[
			["query", "Clara"],
			["flags", '{"arr":[true,null,3]}'],
		],
		[],
	])
	expect(loss.calls).toBe(2)
	expect(prepared.args).toEqual({ query: "Clara", flags: [true, null, 3] })
	expect(await invokeTool(prepared.toolName, prepared.args, testToolContext(), handles)).toBe("found")
	expect(callTool).toHaveBeenCalledOnce()
	expect(callTool).toHaveBeenCalledWith({ name: "find_items", arguments: { query: "Clara", flags: [true, null, 3] } })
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
	const prepared = interpretationCall<{ toolName: string; args: Record<string, unknown> }>("tool-input", [
		{
			id: "call",
			type: "tool",
			label: "Call",
			config: { tool: "find_items", args: { absent: undefined, nil: null, zero: 0, flag: false, empty: {} } },
		},
		[],
		[],
	])
	expect(Object.hasOwn(prepared.args, "absent")).toBe(true)
	expect(prepared.args).toStrictEqual({ absent: undefined, nil: null, zero: 0, flag: false, empty: {} })
})
