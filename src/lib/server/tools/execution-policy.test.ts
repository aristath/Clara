import { expect, it } from "vitest"
import { getBuiltinToolDefinitions } from "./registry"
import {
	executionResources,
	normalizedExecutionArguments,
	resolveExecutionMode,
	splitExecutionArguments,
	toolExecutionPolicy,
} from "./execution-policy"
import policies from "../../../../data/tools/execution.json"

it("explicitly covers every registered builtin, contextual and reviewed MCP tool", () => {
	const definitions = getBuiltinToolDefinitions({
		skills: [{ name: "example", id: "example", description: "", content: "" }],
		agentRunner: () => Promise.resolve("answer"),
	})
	for (const d of definitions)
		if (d.type === "function") expect(policies, d.function.name).toHaveProperty(d.function.name)
	expect(toolExecutionPolicy("himalaya_message_tags_update").mode).toBe("async")
	expect(toolExecutionPolicy("himalaya_message_tags_search").mode).toBe("wait")
	expect(policies).not.toHaveProperty("himalaya_configure")
	expect(toolExecutionPolicy("mcp__new_server__unknown").mode).toBe("wait")
})

it.each([
	["generate_image", {}, "async"],
	["generate_speech", {}, "async"],
	["set_status", {}, "async"],
	["create_speech_clone_prompt", {}, "async"],
	["mcp__firefox__new_page", {}, "wait"],
	["himalaya_message_reply", {}, "wait"],
	["himalaya_message_reply", { send: true }, "async"],
	["himalaya_message_compose", { save: "drafts" }, "async"],
	["himalaya_mailbox_create", { name: "Invoices" }, "async"],
	["himalaya_message_tags_update", { message_ids: ["1"], add: ["invoices"] }, "async"],
	["mcp__firefox__screenshot_page", {}, "wait"],
	["mcp__firefox__screenshot_page", { saveTo: "/tmp/file.png" }, "async"],
	["run_shell", { command: "echo x" }, "wait"],
	["spawn_agent", {}, "wait"],
	["foreach", {}, "async"],
	["repeat", {}, "async"],
	["loop_results", {}, "wait"],
])("resolves %s according to its actual argument contract", (name, args, mode) => {
	expect(resolveExecutionMode(name, args as Record<string, unknown>, {})).toBe(mode)
})

it("coerces documented representations before resolving the conditional mode", () => {
	const definition = getBuiltinToolDefinitions().find(
		(d) => d.type === "function" && d.function.name === "himalaya_message_compose",
	)!
	const args = normalizedExecutionArguments(definition, { send: "True" })
	expect(args.send).toBe(true)
	expect(resolveExecutionMode("himalaya_message_compose", args, {})).toBe("async")
})

it.each(["memory_record", "memory_query", "memory_vocabulary", "memory_graph"])(
	"requires wait execution internally for %s without advertising scheduling controls",
	(name) => {
		expect(resolveExecutionMode(name, {}, {})).toBe("wait")
		expect(resolveExecutionMode(name, {}, { mode: "wait", depends_on: ["prerequisite"] })).toBe("wait")
		expect(() => resolveExecutionMode(name, {}, { mode: "async" })).toThrow("requires wait execution")
		const definition = getBuiltinToolDefinitions().find((d) => d.type === "function" && d.function.name === name)!
		if (definition.type !== "function") throw new Error("Expected a function tool")
		expect(definition.function.parameters?.properties).not.toHaveProperty("_execution")
	},
)

it.each([
	[
		"foreach",
		{ items: '[{"id":1}]', body: '{"tool":"read_file","args":{"path":"/tmp/a"}}', concurrency: "2" },
		{ items: [{ id: 1 }], body: { tool: "read_file", args: { path: "/tmp/a" } }, concurrency: 2 },
	],
	[
		"repeat",
		{ body: '{"prompt":"step"}', count: "2", interval_seconds: "0.5" },
		{ body: { prompt: "step" }, count: 2, interval_seconds: 0.5 },
	],
	[
		"repeat",
		{ body: { prompt: "step" }, until: '{"path":"data.done","equals":true}', max_iterations: "3" },
		{ body: { prompt: "step" }, until: { path: "data.done", equals: true }, max_iterations: 3 },
	],
])("normalizes %s loop containers and controls without changing item JSON types", (name, args, expected) => {
	const definition = getBuiltinToolDefinitions().find((d) => d.type === "function" && d.function.name === name)!
	expect(normalizedExecutionArguments(definition, args)).toEqual(expected)
})

it("keeps execution controls separate from provider business arguments and permits explicit dependencies", () => {
	const { args, options } = splitExecutionArguments({
		text: "hello",
		_execution: { mode: "wait", depends_on: ["job-1"] },
	})
	expect(args).toEqual({ text: "hello" })
	expect(resolveExecutionMode("generate_speech", args, options)).toBe("wait")
	expect(options.depends_on).toEqual(["job-1"])
	expect(() => splitExecutionArguments({ _execution: { mode: "later" } })).toThrow(/async or wait/)
	expect(() => splitExecutionArguments({ _execution: { depends_on: "job-1" } })).toThrow(/array/)
	expect(() => splitExecutionArguments({ _execution: { retry: true } })).toThrow(/Unknown/)
})

it("serializes host resources across users while retaining independent account resources", () => {
	expect(executionResources("generate_speech", {}, "user-1")).not.toEqual(
		executionResources("generate_image", {}, "user-1"),
	)
	expect(executionResources("mcp__firefox__click_by_uid", {}, "user-1")).toEqual(
		executionResources("mcp__firefox__navigate_page", {}, "other"),
	)
	expect(executionResources("himalaya_message_send", { account: "one" }, "user-1")).not.toEqual(
		executionResources("himalaya_message_send", { account: "two" }, "user-1"),
	)
})

it("keeps scheduling controls out of every ordinary builtin schema", () => {
	for (const definition of getBuiltinToolDefinitions({ modelFacing: true })) {
		if (definition.type !== "function") continue
		expect(definition.function.parameters?.properties).not.toHaveProperty("_execution")
	}
})
