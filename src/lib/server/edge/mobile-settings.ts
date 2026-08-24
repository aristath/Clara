import type { DeviceSettings, MCPServerConfig } from "$lib/types/settings"

type JsonObject = Record<string, unknown>

export function applyMobileMcpMutation(settings: DeviceSettings, input: unknown): DeviceSettings {
	const mutation = objectValue(input, "mcp_mutation_required")
	const action = stringValue(mutation.action, "mcp_action_required")
	if (action === "delete") {
		const name = stringValue(mutation.name, "mcp_name_required")
		if (!settings.mcpServers.some((server) => server.name === name)) throw new Error("mcp_server_not_found")
		return { ...settings, mcpServers: settings.mcpServers.filter((server) => server.name !== name) }
	}
	if (action !== "upsert") throw new Error("mcp_action_invalid")

	const patch = objectValue(mutation.server, "mcp_server_required")
	const originalName = optionalString(mutation.originalName)
	const name = stringValue(patch.name, "mcp_name_required").trim()
	if (!name) throw new Error("mcp_name_required")
	const index = settings.mcpServers.findIndex((server) => server.name === (originalName ?? name))
	if (index < 0 && originalName) throw new Error("mcp_server_not_found")
	if (settings.mcpServers.some((server, candidate) => candidate !== index && server.name === name)) {
		throw new Error("mcp_name_conflict")
	}

	const current = index >= 0 ? settings.mcpServers[index] : undefined
	const transport = transportValue(
		patch.transport ?? current?.transport ?? (patch.url !== undefined ? "http" : "stdio"),
	)
	const next =
		transport === "stdio"
			? stdioServer(name, patch, current, mutation)
			: httpServer(name, transport, patch, current, mutation)
	const servers = [...settings.mcpServers]
	if (index >= 0) servers[index] = next
	else servers.push(next)
	return { ...settings, mcpServers: servers }
}

function stdioServer(
	name: string,
	patch: JsonObject,
	current: MCPServerConfig | undefined,
	mutation: JsonObject,
): MCPServerConfig {
	const command =
		optionalString(patch.command) ??
		(current?.transport !== "http" && current?.transport !== "http-adapter" ? current?.command : undefined)
	if (!command?.trim()) throw new Error("mcp_command_required")
	const args = patch.args === undefined ? current?.args : stringArray(patch.args, "mcp_args_invalid")
	const existingEnv =
		current?.transport !== "http" && current?.transport !== "http-adapter" ? current?.env : undefined
	const env = mergeStringMap(existingEnv, patch.env, mutation.removeEnv, "mcp_env_invalid")
	return { name, transport: "stdio", command: command.trim(), ...(args ? { args } : {}), ...(env ? { env } : {}) }
}

function httpServer(
	name: string,
	transport: "http" | "http-adapter",
	patch: JsonObject,
	current: MCPServerConfig | undefined,
	mutation: JsonObject,
): MCPServerConfig {
	const url =
		optionalString(patch.url) ??
		(current?.transport === "http" || current?.transport === "http-adapter" ? current.url : undefined)
	if (!url?.trim()) throw new Error("mcp_url_required")
	const existingHeaders =
		current?.transport === "http" || current?.transport === "http-adapter" ? current.headers : undefined
	const headers = mergeStringMap(existingHeaders, patch.headers, mutation.removeHeaders, "mcp_headers_invalid")
	return { name, transport, url: url.trim(), ...(headers ? { headers } : {}) }
}

function mergeStringMap(
	current: Record<string, string> | undefined,
	patch: unknown,
	remove: unknown,
	error: string,
): Record<string, string> | undefined {
	const next = { ...current }
	if (patch !== undefined) {
		const values = objectValue(patch, error)
		for (const [key, value] of Object.entries(values)) {
			if (!key.trim() || typeof value !== "string") throw new Error(error)
			next[key] = value
		}
	}
	if (remove !== undefined) for (const key of stringArray(remove, error)) delete next[key]
	return Object.keys(next).length > 0 ? next : undefined
}

function objectValue(value: unknown, error: string): JsonObject {
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(error)
	return value as JsonObject
}

function stringValue(value: unknown, error: string): string {
	if (typeof value !== "string" || !value) throw new Error(error)
	return value
}

function optionalString(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined
}

function stringArray(value: unknown, error: string): string[] {
	if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) throw new Error(error)
	return value as string[]
}

function transportValue(value: unknown): "stdio" | "http" | "http-adapter" {
	if (value === "stdio" || value === "http" || value === "http-adapter") return value
	throw new Error("mcp_transport_invalid")
}
