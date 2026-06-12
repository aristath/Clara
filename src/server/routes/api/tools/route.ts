import { json } from "$lib/server/http-kit"
import { TOOL_PERMISSION_PROFILES } from "@clara/shared"
import { loadSettings } from "$lib/server/core/settings"
import { expandSettings } from "$lib/server/core/workspace"
import { listSkills } from "$lib/server/instructions/skills"
import { getOrCreatePool } from "$lib/server/integrations/mcp-pool"
import { getBuiltinToolCatalog } from "$lib/server/tools/registry"
import type { ToolCatalogItem } from "$lib/types/tools"

export async function GET() {
	const settings = expandSettings(await loadSettings())
	const skills = await listSkills()
	const builtinTools = getBuiltinToolCatalog({
		skills: skills.length > 0 ? skills : undefined,
		agentRunner: () => Promise.resolve(""),
	})
	const mcpResult = await Promise.allSettled([getOrCreatePool(settings.mcpServers ?? [])]).then(([result]) => result)
	const mcpTools: ToolCatalogItem[] =
		mcpResult.status === "fulfilled"
			? mcpResult.value.flatMap((handle) =>
					handle.tools.map((tool) => ({
						name: tool.name,
						description: "",
						category: "MCP",
						source: "mcp" as const,
						serverName: handle.name,
					})),
				)
			: []

	return json({
		profiles: TOOL_PERMISSION_PROFILES,
		tools: [...builtinTools, ...mcpTools].sort(
			(a, b) =>
				a.category.localeCompare(b.category) ||
				(a.serverName ?? "").localeCompare(b.serverName ?? "") ||
				a.name.localeCompare(b.name),
		),
		mcp: mcpResult.status === "fulfilled" ? { ok: true } : { ok: false, error: mcpReason(mcpResult.reason) },
	})
}

function mcpReason(reason: unknown): string {
	const message = (reason as { message?: unknown } | null | undefined)?.message
	return (message ?? String(reason)) as string
}
