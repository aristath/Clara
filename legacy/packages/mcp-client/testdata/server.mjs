import { appendFileSync, writeFileSync } from "node:fs"
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js"

export const image = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l1sAAAAASUVORK5CYII="
export const tools = [
	{
		name: "echo",
		description: "External echo description",
		inputSchema: {
			type: "object",
			description: "External schema description",
			properties: {
				limit: { type: "integer", description: "External limit" },
				enabled: { type: "boolean" },
				items: { type: "array", items: { type: "number" } },
				extra: { type: "object" },
			},
		},
	},
	...["shot", "structured", "error", "empty", "blocks", "searxng_web_search", "delay"].map((name) => ({
		name,
		inputSchema: { type: "object", properties: {} },
	})),
]
/** @param {string} name @param {Record<string, any>} args */
export function result(name, args) {
	switch (name) {
		case "echo":
			return { content: [{ type: "text", text: JSON.stringify(args) }] }
		case "shot":
			return {
				content: [
					{ type: "text", text: "Screenshot captured" },
					{
						type: "image",
						data: args.unpadded
							? image.replace(/=+$/, "")
							: args.bytes
								? Buffer.concat([
										Buffer.from(image, "base64"),
										Buffer.alloc(Number(args.bytes)),
									]).toString("base64")
								: image,
						mimeType: "image/png",
					},
				],
			}
		case "structured":
			return { content: [], structuredContent: { selected: "café α🐶", count: 3 } }
		case "error":
			return { isError: true, content: [{ type: "text", text: "Controlled tool error" }] }
		case "empty":
			return { content: [] }
		case "blocks":
			return {
				content: [
					{
						type: "resource",
						resource: { uri: "fixture://resource", mimeType: "text/plain", text: "Resource content" },
					},
				],
			}
		case "searxng_web_search":
			return {
				content: [
					{
						type: "text",
						text:
							args.query === "blocked" ? "429 rate limit" : "URL: https://fixture.test/result\nA result",
					},
				],
			}
		default:
			return { content: [{ type: "text", text: "Completed" }] }
	}
}
/** @param {(name:string,args:Record<string,any>)=>void} onCall */
export function fixtureServer(onCall = () => {}) {
	const server = new Server(
		{ name: "fixture", version: "1.0.0" },
		{ capabilities: { tools: {} }, instructions: "Use echo to inspect normalized arguments." },
	)
	server.setRequestHandler(ListToolsRequestSchema, () => ({ tools }))
	server.setRequestHandler(CallToolRequestSchema, async (request) => {
		const args = request.params.arguments ?? {}
		onCall(request.params.name, args)
		if (args.protocolError) throw new Error("Controlled protocol error")
		if (request.params.name === "delay") await new Promise((resolve) => setTimeout(resolve, Number(args.ms ?? 100)))
		if (request.params.name === "echo" && args.showMetadata)
			return { content: [{ type: "text", text: JSON.stringify(request.params._meta ?? {}) }] }
		return result(request.params.name, args)
	})
	return server
}
if (process.argv[1] === new URL(import.meta.url).pathname) {
	const log = process.argv[2]
	const ownerFile = process.argv.find((arg) => arg.startsWith("--owner="))?.slice("--owner=".length)
	if (ownerFile) writeFileSync(ownerFile, JSON.stringify({ owner: process.ppid, child: process.pid }))
	const server = fixtureServer((name, args) => {
		if (log) appendFileSync(log, JSON.stringify({ name, args }) + "\n")
	})
	await server.connect(new StdioServerTransport())
}
