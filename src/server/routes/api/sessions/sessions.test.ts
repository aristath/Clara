import { conversationRoutes } from "../../../test-conversation-api"
import { fixtureSession, fixtureSessionChange } from "../../../../lib/server/chat/file-test-support"
import { chatStore } from "$lib/server/chat/file-store"
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
let files: ReturnType<typeof chatStore>
beforeAll(() => {
	files = chatStore()
})
const { GET, POST } = conversationRoutes("/api/sessions")
beforeEach(() => {
	files.delete("active-1")
	files.delete("archived-1")
	files.delete("system_notifications")
	fixtureSession(files, "active-1", "Active", 1000, 1000, null)
	fixtureSession(files, "archived-1", "Archived", 1000, 2000, null)
	fixtureSession(files, "system_notifications", "system_notifications", 1000, 3000, null)
	fixtureSessionChange(files, "archived-1", { archived_at: 3000, updated_at: 3000 })
})
afterEach(() => {
	vi.useRealTimers()
})
function makeEvent(url: string) {
	return {
		url: new URL(url),
	} as unknown as Parameters<typeof GET>[0]
}
function makeCreateEvent(body: unknown) {
	return {
		request: new Request("http://test/api/sessions", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
		}),
	} as unknown as Parameters<typeof POST>[0]
}
describe("sessions list route", () => {
	it("lists active sessions by default", async () => {
		const res = await GET(makeEvent("http://test/api/sessions"))
		const rows = (await res.json()) as {
			id: string
		}[]
		expect(rows.map((row) => row.id)).toEqual(["system_notifications", "active-1"])
	})
	it("lists archived sessions when requested", async () => {
		fixtureSessionChange(files, "system_notifications", { archived_at: 3000, updated_at: 3000 })
		const res = await GET(makeEvent("http://test/api/sessions?archived=1"))
		const rows = (await res.json()) as {
			id: string
		}[]
		expect(rows.map((row) => row.id)).toEqual(["archived-1", "system_notifications"])
	})
	it.each([
		["?limit=1", ["system_notifications"], "true"],
		["?archived=1&limit=1", ["archived-1"], "false"],
		["?limit=10", ["system_notifications", "active-1"], "false"],
		["?limit=1.9", ["system_notifications"], "true"],
		["?limit=invalid", ["system_notifications", "active-1"], "false"],
	])("limits session results and reports remaining chats for %s", async (query, ids, hasMore) => {
		const response = await GET(makeEvent("http://test/api/sessions" + query))
		const rows = (await response.json()) as { id: string }[]
		expect(rows.map((row) => row.id)).toEqual(ids)
		expect(response.headers.get("X-Clara-Has-More")).toBe(hasMore)
	})
	it("finds the enabled listening chat before applying the limit without loading the sidebar", async () => {
		fixtureSessionChange(files, "active-1", { meta: { listening_mode: "always-on" } })
		fixtureSessionChange(files, "archived-1", { meta: { listening_mode: "wake" } })
		const response = await GET(makeEvent("http://test/api/sessions?listening=1&limit=1"))
		expect(((await response.json()) as { id: string }[]).map((row) => row.id)).toEqual(["active-1"])
		expect(response.headers.get("X-Clara-Has-More")).toBe("false")
		const archived = await GET(makeEvent("http://test/api/sessions?archived=1&listening=1&limit=1"))
		expect(await archived.json()).toEqual([])
		fixtureSessionChange(files, "active-1", { meta: { listening_mode: "always-on", privacy: { private: true } } })
		expect(await (await GET(makeEvent("http://test/api/sessions?listening=1&limit=1"))).json()).toEqual([])

		fixtureSessionChange(files, "active-1", { meta: { listening_mode: "disabled" } })
		expect(await (await GET(makeEvent("http://test/api/sessions?listening=1&limit=1"))).json()).toEqual([])
	})
	it("creates an unnamed session ready to be titled from its opening conversation", async () => {
		const res = await POST(makeCreateEvent({}))
		const session = (await res.json()) as {
			id: string
			name: string
			name_source: string
		}
		expect(session.name).toBe("New chat")
		expect(session.name_source).toBe("pending")
		files.delete(session.id)
	})
})
