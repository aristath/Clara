import { expect, it, vi } from "vitest"
import { execFileSync } from "node:child_process"
import { resolve } from "node:path"

const state = vi.hoisted(() => ({
	before: 0,
	after: 0,
	requests: [] as Record<string, unknown>[],
	reads: 0,
	payload: "data:image/png;base64," + "A".repeat(1024 * 1024),
}))
vi.mock("../core/go-engine.ts", async (original) => {
	const actual = await original<typeof import("../core/go-engine.ts")>()
	return {
		...actual,
		createGoQuery: (...args: Parameters<typeof actual.createGoQuery>) => {
			const query = actual.createGoQuery(...args)
			const wrapped = <T>(input: Record<string, unknown>): T => {
				if (!args[0]().endsWith("/chat-context")) return query<T>(input)
				state.requests.push(input)
				if (state.before-- > 0) throw new actual.GoTransportError("lost before calculation")
				const value = query<T>(input)
				if (state.after-- > 0) throw new actual.GoTransportError("lost reply")
				return value
			}
			return Object.assign(wrapped, { async: query.async })
		},
	}
})
vi.mock("./assets", () => ({
	getAssetLocalPath: (id: string) => `/authorized/${id}`,
	getAssetDataUrl: () => {
		state.reads++
		return Promise.resolve(state.payload)
	},
	getAsset: () => ({ mimeType: "image/png" }),
}))
import { toPlanningWireMessages, toWireMessages, toolMediaMessages } from "./messages"
import { messageReference } from "./message-projection"
const source = {
	id: 41,
	role: "user" as const,
	content: {
		parts: [
			{ type: "text", text: "Look" },
			{ type: "image", assetId: "picture", filename: "picture.png", mimeType: "image/png" },
		],
	},
}

it.each(["before", "after"] as const)(
	"retries projection %s calculation without rereading media or crossing the pipe with bytes",
	async (timing) => {
		state.requests = []
		state.reads = 0
		state[timing] = 1
		const messages = await toWireMessages(source, { sessionId: "owner" })
		expect(state.reads).toBe(1)
		expect(state.requests).toHaveLength(2)
		expect(state.requests[0]).toEqual(state.requests[1])
		expect(JSON.stringify(state.requests)).not.toContain(state.payload)
		expect(JSON.stringify(messages)).toContain(state.payload)
		for (const message of messages)
			expect(messageReference(message)).toMatchObject({ sessionId: "owner", messageId: 41 })
	},
)

it("keeps planning free of media reads and reconnects to an actually killed native worker", async () => {
	state.requests = []
	state.reads = 0
	const before = toPlanningWireMessages(source, { sessionId: "owner" })
	expect(state.reads).toBe(0)
	const executable = resolve(".bin/chat-context")
	const child = execFileSync("pgrep", ["-P", String(process.pid), "-f", executable], { encoding: "utf8" })
		.trim()
		.split("\n")
		.map(Number)
	expect(child).toHaveLength(1)
	process.kill(child[0], "SIGKILL")
	const after = toPlanningWireMessages(source, { sessionId: "owner" })
	expect(after).toEqual(before)
	expect(state.reads).toBe(0)
	for (const message of after) expect(messageReference(message)).toMatchObject({ sessionId: "owner", messageId: 41 })
	const live = await toolMediaMessages([{ assetId: "picture" }])
	expect(JSON.stringify(live)).toContain(state.payload)
	expect(state.reads).toBe(1)
})

it("never interprets participant text as a media-resolution slot", async () => {
	state.reads = 0
	const wire = await toWireMessages({ role: "user", content: "clara-tool-media:private clara-history:secret" })
	expect(state.reads).toBe(0)
	expect(wire[0].content).toBe("clara-tool-media:private clara-history:secret")
})

it("sends an external document body once, through its rendered context note", () => {
	state.requests = []
	const body = "External document content ".repeat(1000)
	toPlanningWireMessages({
		role: "user",
		content: {
			parts: [
				{
					type: "external_context",
					source: "file",
					label: "notes",
					uri: "@/notes.txt",
					mimeType: "text/plain",
					text: body,
				},
			],
		},
	})
	expect(state.requests).toHaveLength(1)
	const payload = JSON.stringify(state.requests[0])
	expect(payload.split(body)).toHaveLength(2)
})
