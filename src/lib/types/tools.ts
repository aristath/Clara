export interface ToolCatalogItem {
	name: string
	description: string
	category: string
	source: "builtin" | "mcp"
	serverName?: string
}
