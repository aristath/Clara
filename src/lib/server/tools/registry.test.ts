import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { PLAYBOOKS_DIR } from "../core/paths"
import { appRoot } from "../core/app-root"
import { describe, it, expect, vi, afterEach } from "vitest"
import { getBuiltinToolCatalog, getBuiltinToolDefinitions } from "./registry"
import { callTestTool as callBuiltinTool } from "./native-tool-test-support"
import { createRunToolExposure } from "../chat/tool-exposure"
import type { ToolPermissionScope } from "./permissions"
function exposedTools(permissionScope: ToolPermissionScope) {
	return createRunToolExposure({
		permissionScope,
		mcpServers: [],
		mcpLease: {
			handles: () => [],
			states: () => [],
			ensureConnected: () => Promise.resolve(null),
			release: () => Promise.resolve(),
		},
	}).availableDefinitions!()
}

afterEach(() => {
	vi.unstubAllGlobals()
	vi.useRealTimers()
})

it("discovers native LED controls without Advanced Tools or a loaded skill", () => {
	const definitions = exposedTools({ profile: "chat", settings: {} })
	for (const name of [
		"control_lighting",
		"led_status",
		"led_set",
		"led_animations",
		"led_animation_save",
		"led_animation_play",
		"led_stop",
	]) {
		expect(definitions.some((tool) => tool.type === "function" && tool.function.name === name)).toBe(true)
		expect(getBuiltinToolCatalog().find((tool) => tool.name === name)?.category).toBe("Lighting")
	}
})

it("exposes documentation tools with descriptions even when Advanced Tools is off", () => {
	const definitions = exposedTools({ profile: "chat", settings: {} })
	const names = definitions.map((tool) => (tool.type === "function" ? tool.function.name : ""))
	for (const name of ["read_file", "list_directory"]) expect(names).toContain(name)
	for (const name of ["write_file", "run_shell"]) expect(names).not.toContain(name)
	for (const name of ["list_docs", "read_doc"]) {
		expect(names).toContain(name)
		const tool = definitions.find((tool) => tool.type === "function" && tool.function.name === name)!
		if (tool.type !== "function") throw new Error("Documentation tool missing")
		expect(tool.function.description).toContain("Clara's own documentation")
		expect(getBuiltinToolCatalog().find((tool) => tool.name === name)?.category).toBe("Documentation")
	}
})

describe("image tools", () => {
	it("retires the legacy capture tools from both discovery and execution", async () => {
		const names = getBuiltinToolDefinitions({ modelFacing: true }).map((t) =>
			t.type === "function" ? t.function.name : "",
		)
		for (const name of ["legacy_memory_prepare", "legacy_memory_store"]) {
			expect(names).not.toContain(name)
			expect(getBuiltinToolCatalog().some((tool) => tool.name === name)).toBe(false)
			expect(await callBuiltinTool(name, {})).toBeNull()
		}
	})

	it("describes every speech argument independently, including conditional requirements", () => {
		const tool = getBuiltinToolDefinitions().find(
			(tool) => tool.type === "function" && tool.function.name === "generate_speech",
		)!
		if (tool.type !== "function") throw new Error("Speech tool missing")
		expect(tool.function.parameters?.required).toEqual(["text"])
		const properties = tool.function.parameters?.properties as Record<string, { description: string }>
		for (const [name, schema] of Object.entries(properties)) {
			expect(schema.description, name).toMatch(/Required|Optional/)
			expect(schema.description.length, name).toBeGreaterThan(70)
		}
		expect(properties.mode.description).toContain("custom (default)")
		expect(properties.voice.description).toContain("Defaults to Vivian")
		expect(properties.instructions.description).toContain("clone rejects")
		expect(properties.voice_description.description).toContain("British")
		for (const name of ["generate_speech", "speech_voices", "create_speech_clone_prompt"])
			expect(getBuiltinToolCatalog().find((tool) => tool.name === name)?.category).toBe("Voice")
	})
	it("exposes image generation, editing, and attachment tools", () => {
		const names = getBuiltinToolDefinitions()
			.filter((tool) => tool.type === "function")
			.map((tool) => tool.function.name)
		expect(names).toContain("generate_image")
		expect(names).toContain("edit_image")
		expect(names).toContain("attach_image")
		expect(names).toContain("save_media")
		for (const name of [
			"media_list",
			"media_get",
			"media_extract_frames",
			"media_stitch_videos",
			"media_update",
			"get_available_assets_tags",
		]) {
			expect(names).toContain(name)
			expect(getBuiltinToolCatalog().find((tool) => tool.name === name)?.category).toBe("Media")
		}
		expect(names).toContain("read_url")
		expect(names).not.toContain("fetch_url")
		expect(names).not.toContain("list_chat_memory_review_candidates")
		expect(names).not.toContain("mark_chat_memory_reviewed")
		expect(names).toContain("scratchpad_read")
		for (const name of [
			"memory_create",
			"memory_list",
			"memory_search",
			"memory_read",
			"memory_update",
			"memory_delete",
			"memory_vocabulary",
			"memory_graph",
		])
			expect(names).not.toContain(name)
		expect(names).not.toContain("remember_memory")
		expect(names).not.toContain("search_memories")
		expect(names).not.toContain("list_memories")
		expect(names).not.toContain("query_memory_ids")
		expect(names).not.toContain("update_memory")
		expect(names).not.toContain("delete_memory")
		expect(names).toContain("list_playbooks")
		expect(names).toContain("run_playbook")
		expect(names).not.toContain("remember_working_memory")
		expect(names).not.toContain("resolve_memory")
		expect(names).not.toContain("recolor_image")
		expect(names).not.toContain("set_status")
	})

	it("exposes read_url as the only built-in URL reader", () => {
		const byName = new Map(
			getBuiltinToolDefinitions()
				.filter((tool) => tool.type === "function")
				.map((tool) => [tool.function.name, tool.function.description ?? ""]),
		)

		expect(byName.get("read_url")).toBeTruthy()
	})

	it("exposes the complete local cooking capability", () => {
		const definitions = getBuiltinToolDefinitions().flatMap((tool) =>
			tool.type === "function" && tool.function.name.startsWith("cooking_") ? [tool] : [],
		)
		const names = definitions.map((tool) => tool.function.name)
		expect(names.filter((name) => name.startsWith("cooking_"))).toHaveLength(13)
		expect(names).toContain("cooking_find_pairings")
		expect(names).toContain("cooking_dish_analysis")
		expect(names).toContain("cooking_morph")
		for (const definition of definitions) {
			expect(definition.function.description?.trim()).toBeTruthy()
			for (const property of Object.values(definition.function.parameters?.properties ?? {}) as {
				description?: string
			}[]) {
				expect(property.description?.trim()).toBeTruthy()
			}
		}
		expect(getBuiltinToolCatalog().filter((item) => item.category === "Cooking")).toHaveLength(13)
	})
})

describe("contextual tools", () => {
	it("exposes load_skill when skills are available", () => {
		const withoutContext = getBuiltinToolDefinitions()
			.filter((tool) => tool.type === "function")
			.map((tool) => tool.function.name)
		expect(withoutContext).not.toContain("load_skill")

		const withContext = getBuiltinToolDefinitions({
			skills: [{ name: "manage-skills", description: "Manage skills.", content: "Skill body." }],
		})
			.filter((tool) => tool.type === "function")
			.map((tool) => tool.function.name)
		expect(withContext).toContain("load_skill")
	})

	it("loads skill content by name", async () => {
		const out = await callBuiltinTool(
			"load_skill",
			{
				name: "manage-skills",
			},
			{
				skills: [{ name: "manage-skills", description: "Manage skills.", content: "Skill body." }],
			},
		)

		expect(out).toContain("# Skill: manage-skills")
		expect(out).toContain("Skill body.")
	})

	it("does not expose enqueue_task as an LLM tool", () => {
		const names = getBuiltinToolDefinitions({
			agentAvailable: true,
			skills: [{ name: "manage-skills", description: "Manage skills.", content: "Skill body." }],
		})
			.filter((tool) => tool.type === "function")
			.map((tool) => tool.function.name)
		expect(names).not.toContain("enqueue_task")
		expect(names).toContain("run_playbook")
	})
})

it("isolates a damaged editable image schema from other tools", () => {
	const folder = join(PLAYBOOKS_DIR, "generate-clara-image")
	const path = join(folder, "tools.json")
	const definitions = JSON.parse(
		readFileSync(join(appRoot(), "data/playbooks/generate-clara-image/tools.json"), "utf8"),
	) as Record<string, unknown>
	delete definitions.generate_image
	mkdirSync(folder, { recursive: true })
	writeFileSync(path, JSON.stringify(definitions))
	try {
		const names = getBuiltinToolDefinitions().map((t) => (t.type === "function" ? t.function.name : ""))
		expect(names).not.toContain("generate_image")
		expect(names).toContain("edit_image")
		expect(names).toContain("read_doc")
	} finally {
		rmSync(folder, { recursive: true, force: true })
	}
})
