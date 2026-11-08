import { afterEach, expect, it, vi } from "vitest"
import { chatStore } from "$lib/server/chat/file-store"
import { fixtureSession } from "$lib/server/chat/file-test-support"
import { markSessionPrivate, unlockSession } from "$lib/server/chat/privacy"
import { saveContextSnapshot } from "$lib/server/chat/context-snapshot"
import { runWithUserContext } from "$lib/server/core/users"
import { previewChatContext } from "$lib/server/chat/context-preview"
import { prepareChatRecall } from "$lib/server/memory/context"
import { GET, POST } from "./route"

vi.mock("$lib/server/memory/context", () => ({ prepareChatRecall: vi.fn().mockResolvedValue(undefined) }))
vi.mock("$lib/server/chat/context-preview", () => ({ previewChatContext: vi.fn() }))
const id = "inspect-context"
const snapshot = {
	source: "sent" as const,
	capturedAt: 100,
	request: { model: "test", messages: [{ role: "system", content: "private SOUL" }] },
}
afterEach(() => {
	chatStore().delete(id)
	vi.clearAllMocks()
})
function event(query = "", session = id) {
	const url = new URL(`http://test/api/sessions/${session}/context${query}`)
	return { params: { id: session }, url, request: new Request(url) } as unknown as Parameters<typeof GET>[0]
}
it("returns a complete saved request with no-store, or null before the first request", async () => {
	fixtureSession(chatStore(), id)
	expect(await (await GET(event())).json()).toEqual({ snapshot: null })
	saveContextSnapshot(chatStore().directory, id, snapshot)
	const response = await GET(event())
	expect(response.headers.get("cache-control")).toBe("no-store")
	expect(await response.json()).toEqual({ snapshot })
	expect(previewChatContext).not.toHaveBeenCalled()
})
it("builds the requested preview with its agent, temperature and cancellation signal", async () => {
	fixtureSession(chatStore(), id, id, 1, 1, "agent")
	const preview = { ...snapshot, source: "preview" as const }
	vi.mocked(previewChatContext).mockResolvedValue(preview)
	const input = event("?source=preview&temperature=0.7")
	expect(await (await GET(input)).json()).toEqual({ snapshot: preview })
	expect(previewChatContext).toHaveBeenCalledWith(id, input.request.signal, "agent", 0.7, false)
})
it("counts an inactive chat without returning its prompt in a count-only response", async () => {
	fixtureSession(chatStore(), id)
	const count = { tokens: 42000, model: "test", contextWindow: 128000, capturedAt: 123 }
	vi.mocked(previewChatContext).mockResolvedValue({ ...snapshot, source: "preview", tokenCount: count })
	const input = event("?source=preview&count=only")
	const response = await GET(input)
	expect(await response.json()).toEqual({ count })
	expect(response.headers.get("cache-control")).toBe("no-store")
	expect(previewChatContext).toHaveBeenCalledWith(id, input.request.signal, undefined, undefined, true)
})
it("protects count-only requests with the same profile and unlock requirements", async () => {
	fixtureSession(chatStore(), id)
	await runWithUserContext("other-count-profile", async () => {
		await expect(GET(event("?source=preview&count=only"))).rejects.toMatchObject({ status: 404 })
	})
	markSessionPrivate(id, "password")
	await expect(GET(event("?source=preview&count=only"))).rejects.toMatchObject({ status: 423 })
	expect(previewChatContext).not.toHaveBeenCalled()
})
it.each(["sent", "preview"])("protects %s context while private chats are locked", async (source) => {
	fixtureSession(chatStore(), id)
	saveContextSnapshot(chatStore().directory, id, snapshot)
	markSessionPrivate(id, "password")
	await expect(GET(event(`?source=${source}`))).rejects.toMatchObject({ status: 423 })
	expect(previewChatContext).not.toHaveBeenCalled()
	unlockSession(id, "password")
	expect((await GET(event())).status).toBe(200)
})
it("does not expose another profile's saved request", async () => {
	fixtureSession(chatStore(), id)
	saveContextSnapshot(chatStore().directory, id, snapshot)
	await runWithUserContext("context-other-profile", async () => {
		await expect(GET(event())).rejects.toMatchObject({ status: 404 })
		fixtureSession(chatStore(), id)
		try {
			expect(await (await GET(event())).json()).toEqual({ snapshot: null })
		} finally {
			chatStore().delete(id)
		}
	})
})
it.each(["?source=bad", "?source=preview&temperature=-1", "?temperature=no"])(
	"rejects invalid selectors %s",
	async (query) => {
		fixtureSession(chatStore(), id)
		await expect(GET(event(query))).rejects.toMatchObject({ status: 400 })
	},
)
it("rejects missing and system-only sessions", async () => {
	await expect(GET(event())).rejects.toMatchObject({ status: 404 })
	await expect(GET(event("", "system_notifications"))).rejects.toMatchObject({ status: 404 })
})

it("prepares recall without returning the private model request", async () => {
	fixtureSession(chatStore(), id)
	const response = await POST(event())
	expect(await response.json()).toEqual({ ok: true })
	expect(response.headers.get("cache-control")).toBe("no-store")
	expect(prepareChatRecall).toHaveBeenCalledWith(id)
})
it("does not prepare a locked or another profile's chat", async () => {
	fixtureSession(chatStore(), id)
	markSessionPrivate(id, "password")
	await expect(POST(event())).rejects.toMatchObject({ status: 423 })
	expect(prepareChatRecall).not.toHaveBeenCalled()
	await runWithUserContext("other-recall-profile", async () => {
		await expect(POST(event())).rejects.toMatchObject({ status: 404 })
	})
})
