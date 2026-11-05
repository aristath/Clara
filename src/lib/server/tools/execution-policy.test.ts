import * as settingsModule from "../core/settings"
import { expect, it, vi } from "vitest"
import { getBuiltinToolDefinitions } from "./registry"
import {
	executionResources,
	normalizedExecutionArguments,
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
	expect(toolExecutionPolicy("mcp__new_server__unknown")).toEqual({})
})

it.each(["wait", "async", "later"])("rejects the removed execution mode %s", (mode) => {
	expect(() => splitExecutionArguments({ _execution: { mode } })).toThrow("Execution modes were removed")
})

it("coerces documented representations without any argument-sensitive execution mode", () => {
	const definition = getBuiltinToolDefinitions().find(
		(d) => d.type === "function" && d.function.name === "write_file",
	)!
	const args = normalizedExecutionArguments(definition, { path: "/tmp/file", content: "text", append: "True" })
	expect(args.append).toBe(true)
})

it.each(["memory_create", "memory_list", "memory_vocabulary", "memory_graph"])(
	"exposes %s without execution-mode controls",
	(name) => {
		const selected = vi
			.spyOn(settingsModule, "loadDeviceSettings")
			.mockReturnValue({ memoryEngine: "legacy" } as import("@clara/shared").DeviceSettings)
		const definition = getBuiltinToolDefinitions().find((d) => d.type === "function" && d.function.name === name)!
		selected.mockRestore()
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
	const selected = vi
		.spyOn(settingsModule, "loadDeviceSettings")
		.mockReturnValue({ memoryEngine: "legacy" } as import("@clara/shared").DeviceSettings)
	const definition = getBuiltinToolDefinitions().find((d) => d.type === "function" && d.function.name === name)!
	selected.mockRestore()
	expect(normalizedExecutionArguments(definition, args)).toEqual(expected)
})

it("keeps execution controls separate from provider business arguments and permits explicit dependencies", () => {
	const { args, options } = splitExecutionArguments({
		text: "hello",
		_execution: { depends_on: ["job-1"] },
	})
	expect(args).toEqual({ text: "hello" })
	expect(options.depends_on).toEqual(["job-1"])
	expect(() => splitExecutionArguments({ _execution: { mode: "later" } })).toThrow(/Execution modes were removed/)
	expect(() => splitExecutionArguments({ _execution: { depends_on: "job-1" } })).toThrow(/array/)
	expect(() => splitExecutionArguments({ _execution: { retry: true } })).toThrow(/Unknown/)
})

it("serializes host resources across users while retaining independent profile resources", () => {
	expect(executionResources("generate_speech", "user-1")).not.toEqual(executionResources("generate_image", "user-1"))
	expect(executionResources("mcp__firefox__click_by_uid", "user-1")).toEqual(
		executionResources("mcp__firefox__navigate_page", "other"),
	)
	expect(executionResources("write_file", "user-1")).not.toEqual(executionResources("write_file", "other"))
})

it("keeps scheduling controls out of every ordinary builtin schema", () => {
	for (const definition of getBuiltinToolDefinitions({ modelFacing: true })) {
		if (definition.type !== "function") continue
		expect(definition.function.parameters?.properties).not.toHaveProperty("_execution")
	}
})

it("serializes file transcription across profiles without reserving the media GPU", () => {
	expect(executionResources("transcribe_audio", "user-1")).toEqual(["host:asr-files"])
	expect(executionResources("transcribe_audio", "other")).toEqual(["host:asr-files"])
	expect(executionResources("listen_to_speech", "user-1")).toEqual([])
})
