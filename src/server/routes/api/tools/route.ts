import { ShortcodeStore } from "$lib/server/shortcodes/store"
import { json } from "$lib/server/http-kit"
import { TOOL_PERMISSION_PROFILES } from "@clara/shared"
import { loadSettings } from "$lib/server/core/settings"
import { expandSettings } from "$lib/server/core/workspace"
import { listSkills } from "$lib/server/instructions/skills"
import { acquireMcpPool } from "$lib/server/integrations/mcp-pool"
import { getMcpToolCatalog } from "$lib/server/integrations/mcp"
import { getBuiltinToolCatalog } from "$lib/server/tools/registry"
import type { ToolCatalogItem } from "$lib/types/tools"

export async function GET() {
	const settings = expandSettings(await loadSettings())
	const skills = await listSkills()
	const builtinTools = getBuiltinToolCatalog({
		skills: skills.length > 0 ? skills : undefined,
		agentRunner: () => Promise.resolve(""),
	})
	const lease = await acquireMcpPool(settings.mcpServers ?? [])
	try {
		const mcpTools: ToolCatalogItem[] = getMcpToolCatalog(lease.handles())
		const unavailable = lease.states().filter((state) => state.status !== "available")
		return json({
			profiles: TOOL_PERMISSION_PROFILES,
			shortcodes: new ShortcodeStore()
				.list()
				.items.map(({ recipe }) => ({ name: recipe.name, description: recipe.description })),
			tools: [...builtinTools, ...mcpTools].sort(
				(a, b) =>
					a.category.localeCompare(b.category) ||
					(a.serverName ?? "").localeCompare(b.serverName ?? "") ||
					a.name.localeCompare(b.name),
			),
			mcp:
				unavailable.length === 0
					? { ok: true }
					: {
							ok: false,
							error: unavailable
								.map((state) => `${state.name}: ${state.reason ?? state.status}`)
								.join(", "),
						},
		})
	} finally {
		await lease.release()
	}
}
