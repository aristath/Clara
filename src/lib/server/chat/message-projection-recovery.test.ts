import { recallProvider } from "../memory/recall-test-support"
import { fixtureSession, fixtureMessage } from "./file-test-support"
import { beforeAll, expect, it, vi } from "vitest"
import { restartTestCoreOwner } from "../../../server/test-core-owner"
import { seedContextImage, contextPNGURL } from "./media-context-test-support"

const state = vi.hoisted(() => ({ before: 0, after: 0, requests: [] as Record<string, unknown>[] }))
vi.mock("../core/domain-client", async (original) => {
	const actual = await original<typeof import("../core/domain-client")>()
	const observe = (input: Record<string, unknown>) => {
		if (input.domain !== "chat-context" || input.op !== "message-project") return false
		state.requests.push(input)
		return true
	}
	const query = <T>(input: Record<string, unknown>): T => {
		const selected = observe(input)
		if (selected && state.before-- > 0) throw new GoTransportError("lost before calculation")
		const result = actual.domainTransport<T>(input)
		if (selected && state.after-- > 0) throw new GoTransportError("lost reply")
		return result
	}
	return {
		...actual,
		get executionHostIdentity() {
			return actual.executionHostIdentity
		},
		domainTransport: Object.assign(query, {
			async: async <T>(input: Record<string, unknown>, signal?: AbortSignal): Promise<T> => {
				const selected = observe(input)
				if (selected && state.before-- > 0) throw new GoTransportError("lost before calculation")
				const result = await actual.domainTransport.async<T>(input, signal)
				if (selected && state.after-- > 0) throw new GoTransportError("lost reply")
				return result
			},
		}),
	}
})
import { GoTransportError } from "../core/go-engine"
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
beforeAll(async () => {
	await seedContextImage("picture")
})

it.each(["before", "after"] as const)(
	"recovers projection %s calculation without sending media bytes in the request",
	async (timing) => {
		state.requests = []
		state[timing] = 1
		const messages = await toWireMessages(source, { sessionId: "owner" })
		expect(state.requests).toHaveLength(2)
		expect(state.requests[0].message).toEqual(state.requests[1].message)
		expect(state.requests[0].options).toEqual(state.requests[1].options)
		expect(JSON.stringify(state.requests)).not.toContain(contextPNGURL)
		expect(JSON.stringify(messages)).toContain(contextPNGURL)
		for (const message of messages)
			expect(messageReference(message)).toMatchObject({ sessionId: "owner", messageId: 41 })
	},
)
it("retains planning and media visibility across an actual Core owner kill", async () => {
	const before = toPlanningWireMessages(source, { sessionId: "owner" })
	expect(JSON.stringify(before)).not.toContain(contextPNGURL)
	const replacement = await restartTestCoreOwner()
	expect(replacement.after).not.toBe(replacement.before)
	const after = toPlanningWireMessages(source, { sessionId: "owner" })
	expect(after).toEqual(before)
	for (const message of after) expect(messageReference(message)).toMatchObject({ sessionId: "owner", messageId: 41 })
	const live = await toolMediaMessages([{ assetId: "picture" }])
	expect(JSON.stringify(live)).toContain(contextPNGURL)
})
it("never interprets participant text as a media-resolution slot", async () => {
	const wire = await toWireMessages({ role: "user", content: "clara-tool-media:private clara-history:secret" })
	expect(wire).toEqual([{ role: "user", content: "clara-tool-media:private clara-history:secret" }])
})
it("sends an external document body once for native note rendering", () => {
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
	expect(JSON.stringify(state.requests[0]).split(body)).toHaveLength(2)
})

it("preserves actionable media errors through native context assembly", async () => {
	const { saveAssetBuffer, getAssetDataUrl, UnsupportedImageFormatError } = await import("./assets")
	await saveAssetBuffer(Buffer.from("broken image"), {
		id: "broken",
		filename: "broken.avif",
		mimeType: "image/avif",
	})
	await expect(getAssetDataUrl("absent")).rejects.toMatchObject({ code: "ASSET_NOT_FOUND" })
	await expect(getAssetDataUrl("broken")).rejects.toBeInstanceOf(UnsupportedImageFormatError)
	await expect(
		toWireMessages({
			role: "user",
			content: { parts: [{ type: "image", assetId: "broken", filename: "broken.avif", mimeType: "image/avif" }] },
		}),
	).rejects.toMatchObject({ code: "UNSUPPORTED_IMAGE_FORMAT", status: 415 })
})

it("retains source-checked recollections through actual Core replacement during a provider outage", async () => {
	const { chatStore } = await import("./file-store")
	const { contextFrameFixture } = await import("./context-frame-test-support")
	const { selectSystemContext } = await import("./system-context")
	const { tagMessageReference } = await import("./message-projection")
	const recall = await recallProvider()
	recall.items = [{ id: "remembered", content: "The orchestra rehearsal felt joyful." }]
	const files = chatStore(),
		sessionId = "recall-replacement"
	fixtureSession(files, sessionId)
	const id = fixtureMessage(files, sessionId, "user", "orchestra")
	const messages = [
		{ role: "system" as const, content: "Context" },
		tagMessageReference({ role: "user" as const, content: "orchestra" }, { sessionId, messageId: id }),
	]
	const frame = contextFrameFixture("Context")
	const { modelTestClient } = await import("../llm/http-test-support")
	const model = await modelTestClient(() => {
		throw new Error("Recall projection must not generate a completion")
	})
	const settings = {
		llmBaseUrl: model.baseURL,
		llmApiKey: "",
		defaultModel: "fixture",
		mcpServers: [],
		songyaBaseUrl: recall.url,
		workspace: "/tmp",
	}
	const first = await selectSystemContext(frame, messages, { tokenLimit: 10000 }, { sessionId, settings })
	expect(JSON.stringify(first.messages)).toContain("felt joyful")
	await restartTestCoreOwner()
	recall.unavailable = true
	const next = await selectSystemContext(
		frame,
		messages,
		{ tokenLimit: 10000 },
		{ sessionId, settings, recallState: first.recallState },
	)
	expect(next.messages.filter((message) => "name" in message && message.name === "recalled_memory")).toEqual(
		first.messages.filter((message) => "name" in message && message.name === "recalled_memory"),
	)
	expect(
		JSON.stringify(next.messages.filter((message) => "name" in message && message.name === "clara_runtime")),
	).toContain("Songya recall unavailable; cached evidence retained.")
	expect(JSON.stringify(next.messages)).toContain("felt joyful")
	files.updateMessage(sessionId, id, (message) => {
		message.content = { version: 1, parts: [{ type: "text", text: "A different subject" }] }
	})
	const edited = await selectSystemContext(
		frame,
		messages,
		{ tokenLimit: 10000 },
		{ sessionId, settings, recallState: next.recallState },
	)
	expect(JSON.stringify(edited.messages)).not.toContain("felt joyful")
})
