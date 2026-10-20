import { executionDefinition } from "./execution-policy"
import { ShortcodeStore } from "../shortcodes/store"
import { validateRecipe } from "../shortcodes/recipes"
import { validateRecipeTarget } from "../shortcodes/capabilities"
import { requiredStringArg, optionalStringArg, type BuiltinTool } from "./types"

export const shortcodeTools: BuiltinTool[] = [
	{
		name: "shortcode_recipes",
		definition: {
			type: "function",
			function: {
				name: "shortcode_recipes",
				description: "",
				parameters: {
					type: "object",
					additionalProperties: false,
					properties: {
						action: {
							type: "string",
							enum: [
								"list",
								"read",
								"validate",
								"save",
								"enable",
								"disable",
								"delete",
								"history",
								"restore",
							],
							description: "",
						},
						name: { type: "string", description: "" },
						recipe: { type: "object", additionalProperties: true, description: "" },
						expected_revision: { type: "string", description: "" },
						revision: { type: "string", description: "" },
					},
					required: ["action"],
				},
			},
		},
		execute: async (args, ctx) => {
			const store = new ShortcodeStore(),
				action = requiredStringArg(args.action, "action")
			if (action === "list")
				return {
					ok: true,
					text: "Inline action recipes. Definitions live in @/shortcodes/; changes apply next generation.",
					data: { directory: store.directory, ...store.list() },
				}
			const name = requiredStringArg(args.name, "name"),
				expected = optionalStringArg(args.expected_revision, "expected_revision")
			if (action === "read")
				return {
					ok: true,
					text: "Shortcode recipe read.",
					data: { ...store.readRecipe(name), path: `@/shortcodes/${name}.json` },
				}
			if (action === "history")
				return {
					ok: true,
					text: "Previous recipe revisions; restore one with action=restore.",
					data: { revisions: store.history(name) },
				}
			if (action === "delete") {
				store.delete(name, expected)
				return { ok: true, text: "Recipe deleted. Previous versions remain available through history." }
			}
			let recipe =
				action === "restore"
					? store.historical(name, requiredStringArg(args.revision, "revision"))
					: action === "enable" || action === "disable"
						? { ...store.readRecipe(name).recipe, enabled: action === "enable" }
						: validateRecipe(name, args.recipe)
			if (!["validate", "save", "enable", "disable", "restore"].includes(action))
				throw new Error("Unknown inline action recipe action")
			recipe = validateRecipe(name, recipe)
			const { getBuiltinToolDefinitions } = await import("./registry")
			const { getResolvedMcpTools } = await import("../integrations/mcp")
			const { acquireMcpPool } = await import("../integrations/mcp-pool")
			const { loadSettings } = await import("../core/settings")
			const { filterToolsForProfile } = await import("./permissions")
			const settings = await loadSettings()
			const lease = await acquireMcpPool(settings.mcpServers ?? [], {
				waitForInitial: false,
				signal: ctx?.signal,
			})
			try {
				if (recipe.tool_call?.startsWith("mcp__"))
					for (const server of settings.mcpServers ?? [])
						if (recipe.tool_call.startsWith(`mcp__${server.name.replace(/[^a-zA-Z0-9_-]/g, "_")}__`))
							await lease.ensureConnected(server.name, { wait: true, signal: ctx?.signal })
				const definitions = filterToolsForProfile(
					[
						...getBuiltinToolDefinitions(ctx),
						...getResolvedMcpTools(lease.handles()).map((t) => t.definition),
					],
					{ settings, profile: ctx?.profile ?? "chat", sessionId: ctx?.sessionId },
				)
				if (recipe.enabled) validateRecipeTarget(recipe, definitions.map(executionDefinition))
			} finally {
				await lease.release()
			}
			if (action === "validate")
				return { ok: true, text: "Recipe and target binding are valid. Nothing saved.", data: { recipe } }
			const saved = store.save(name, recipe, expected)
			return {
				ok: true,
				text: "Recipe saved. Available on the next generation without a restart.",
				data: { ...saved, path: `@/shortcodes/${name}.json` },
			}
		},
	},
]
