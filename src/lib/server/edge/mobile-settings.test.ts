import { describe, expect, it } from "vitest"
import type { DeviceSettings } from "$lib/types/settings"
import { applyMobileMcpMutation } from "./mobile-settings"

const settings: DeviceSettings = {
	llmBaseUrl: "http://router/v1",
	llmApiKey: "secret",
	defaultModel: "clara",
	mcpServers: [
		{
			name: "private",
			title: "Private",
			description: "Private records",
			transport: "http",
			url: "https://old.example",
			headers: { Authorization: "Bearer secret", "X-Label": "old" },
		},
	],
}

describe("mobile MCP settings mutations", () => {
	it("updates visible fields without losing redacted secrets", () => {
		const next = applyMobileMcpMutation(settings, {
			action: "upsert",
			originalName: "private",
			server: {
				name: "renamed",
				title: "Private data",
				description: "Read private records",
				transport: "http",
				url: "https://new.example",
				headers: { "X-Label": "new" },
			},
		})

		expect(next.mcpServers).toEqual([
			{
				name: "renamed",
				title: "Private data",
				description: "Read private records",
				transport: "http",
				url: "https://new.example",
				headers: { Authorization: "Bearer secret", "X-Label": "new" },
			},
		])
	})

	it("replaces and explicitly removes individual credentials", () => {
		const replaced = applyMobileMcpMutation(settings, {
			action: "upsert",
			server: { name: "private", headers: { Authorization: "Bearer replacement" } },
			removeHeaders: ["X-Label"],
		})
		expect(replaced.mcpServers[0]?.headers).toEqual({ Authorization: "Bearer replacement" })
		expect(replaced.mcpServers[0]).toMatchObject({ title: "Private", description: "Private records" })
	})

	it("adds stdio servers and deletes by stable name", () => {
		const added = applyMobileMcpMutation(settings, {
			action: "upsert",
			server: {
				name: "files",
				transport: "stdio",
				command: "npx",
				args: ["-y", "files-mcp"],
				env: { MODE: "safe" },
			},
		})
		expect(added.mcpServers[1]).toMatchObject({ name: "files", command: "npx", env: { MODE: "safe" } })
		expect(applyMobileMcpMutation(added, { action: "delete", name: "files" }).mcpServers).toHaveLength(1)
	})

	it("rejects missing targets, conflicts, and malformed maps", () => {
		expect(() => applyMobileMcpMutation(settings, { action: "delete", name: "missing" })).toThrow(
			"mcp_server_not_found",
		)
		expect(() =>
			applyMobileMcpMutation(settings, { action: "upsert", originalName: "missing", server: { name: "x" } }),
		).toThrow("mcp_server_not_found")
		expect(() =>
			applyMobileMcpMutation(settings, { action: "upsert", server: { name: "private", headers: { A: 1 } } }),
		).toThrow("mcp_headers_invalid")
	})

	it("rejects oversized discovery metadata", () => {
		expect(() =>
			applyMobileMcpMutation(settings, {
				action: "upsert",
				server: { name: "new", title: "x".repeat(121), transport: "http", url: "https://mcp.example" },
			}),
		).toThrow("mcp_title_too_long")
		expect(() =>
			applyMobileMcpMutation(settings, {
				action: "upsert",
				server: {
					name: "new",
					description: "x".repeat(501),
					transport: "http",
					url: "https://mcp.example",
				},
			}),
		).toThrow("mcp_description_too_long")
	})
})
