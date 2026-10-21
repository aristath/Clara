import { describe, it, expect, vi, afterEach } from "vitest"
import { callBuiltinTool, getBuiltinToolCatalog, getBuiltinToolDefinitions } from "./registry"
import { filterToolsForProfile } from "./permissions"

afterEach(() => {
	vi.unstubAllGlobals()
	vi.useRealTimers()
})

it("discovers native LED controls without Advanced Tools or a loaded skill", () => {
	const definitions = filterToolsForProfile(getBuiltinToolDefinitions(), { profile: "chat", settings: {} })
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
	const definitions = filterToolsForProfile(getBuiltinToolDefinitions(), { profile: "chat", settings: {} })
	const names = definitions.map((tool) => (tool.type === "function" ? tool.function.name : ""))
	expect(names).not.toContain("read_file")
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
		for (const name of ["media_list", "media_get", "media_update", "get_available_assets_tags"]) {
			expect(names).toContain(name)
			expect(getBuiltinToolCatalog().find((tool) => tool.name === name)?.category).toBe("Media")
		}
		expect(names).toContain("read_url")
		expect(names).not.toContain("fetch_url")
		expect(names).not.toContain("list_chat_memory_review_candidates")
		expect(names).not.toContain("mark_chat_memory_reviewed")
		expect(names).toContain("scratchpad_read")
		for (const name of ["memory_record", "memory_query", "memory_vocabulary", "memory_graph"])
			expect(names).toContain(name)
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
		expect(names).toContain("set_status")
		expect(names).toContain("phone_notification_search")
		expect(names).toContain("phone_notification_action")
		expect(names).toContain("phone_notification_command_status")
		expect(names).toContain("phone_device_list")
		expect(names).toContain("phone_message_compose")
		expect(names).toContain("phone_call_prepare")
		expect(names).toContain("phone_call_place")
		expect(names).toContain("phone_alarm_set")
		expect(names).toContain("phone_timer_start")
		expect(names).toContain("phone_flashlight_set")
		expect(names).toContain("phone_volume_adjust")
		expect(names).toContain("phone_media_control")
		expect(names).toContain("phone_dnd_set")
		expect(names).toContain("phone_app_open")
		expect(names).toContain("phone_settings_open")
		expect(names).toContain("phone_link_open")
		expect(names).toContain("phone_email_compose")
		expect(names).toContain("phone_contact_open")
		expect(names).toContain("phone_document_open")
		expect(names).toContain("phone_clipboard_read")
		expect(names).toContain("phone_clipboard_write")
		expect(names).toContain("phone_accessibility_run")
		expect(names).toContain("phone_device_command_status")
		expect(names).toContain("phone_contact_search")
		expect(names).toContain("phone_contact_resolve")
		expect(names).toContain("phone_contact_duplicate_candidates")
		expect(names).toContain("phone_contact_create")
		expect(names).toContain("phone_contact_edit")
		expect(names).toContain("phone_contact_delete")
		expect(names).toContain("phone_person_link")
		expect(names).toContain("phone_health_access")
		expect(names).toContain("phone_health_search")
		expect(names).toContain("phone_health_summary")
		expect(names).toContain("phone_health_record")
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

	it("fully describes Android communication tools and their arguments", () => {
		const names = new Set([
			"phone_device_list",
			"phone_message_compose",
			"phone_call_prepare",
			"phone_call_place",
			"phone_alarm_set",
			"phone_timer_start",
			"phone_flashlight_set",
			"phone_volume_adjust",
			"phone_media_control",
			"phone_dnd_set",
			"phone_app_open",
			"phone_settings_open",
			"phone_link_open",
			"phone_email_compose",
			"phone_contact_open",
			"phone_clipboard_read",
			"phone_clipboard_write",
			"phone_accessibility_run",
			"phone_device_command_status",
			"phone_notification_action",
			"phone_notification_command_status",
			"phone_location_current",
			"phone_context_history",
			"phone_device_context",
			"phone_place_list",
			"phone_place_save",
			"phone_place_remove",
			"phone_navigation_open",
			"phone_health_access",
			"phone_health_search",
			"phone_health_summary",
			"phone_health_record",
		])
		const definitions = getBuiltinToolDefinitions().flatMap((tool) =>
			tool.type === "function" && names.has(tool.function.name) ? [tool.function] : [],
		)

		expect(definitions).toHaveLength(names.size)
		for (const definition of definitions) {
			expect(definition.description?.trim()).toBeTruthy()
			for (const property of Object.values(definition.parameters?.properties ?? {}) as {
				description?: string
			}[]) {
				expect(property.description?.trim()).toBeTruthy()
			}
		}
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
			agentRunner: () => Promise.resolve(""),
			skills: [{ name: "manage-skills", description: "Manage skills.", content: "Skill body." }],
		})
			.filter((tool) => tool.type === "function")
			.map((tool) => tool.function.name)
		expect(names).not.toContain("enqueue_task")
		expect(names).toContain("run_playbook")
	})
})
