import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import type { SessionStmts } from "$lib/server/core/user-db"

vi.mock("$lib/server/core/user-db", async () => {
	const real = await vi.importActual<typeof import("$lib/server/core/user-db")>("$lib/server/core/user-db")
	const handle = real.createSessionsDb(":memory:")
	return {
		createSessionsDb: real.createSessionsDb,
		db: handle.db,
		stmts: handle.stmts,
		getSessionsHandle: () => handle,
	}
})

let stmts: SessionStmts

beforeAll(async () => {
	const mod = await import("$lib/server/core/user-db")
	stmts = mod.stmts
})

const { GET, POST } = await import("./route")

beforeEach(() => {
	stmts.deleteSession.run("active-1")
	stmts.deleteSession.run("archived-1")
	stmts.deleteSession.run("system_notifications")
	stmts.insertSession.run("active-1", "Active", 1000, 1000, null)
	stmts.insertSession.run("archived-1", "Archived", 1000, 2000, null)
	stmts.insertSession.run("system_notifications", "system_notifications", 1000, 3000, null)
	stmts.updateSessionArchive.run(3000, 3000, "archived-1")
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
		const rows = (await res.json()) as { id: string }[]
		expect(rows.map((row) => row.id)).toEqual(["active-1"])
	})

	it("lists archived sessions when requested", async () => {
		stmts.updateSessionArchive.run(3000, 3000, "system_notifications")
		const res = await GET(makeEvent("http://test/api/sessions?archived=1"))
		const rows = (await res.json()) as { id: string }[]
		expect(rows.map((row) => row.id)).toEqual(["archived-1"])
	})

	it("creates an unnamed session ready to be titled from its opening conversation", async () => {
		const res = await POST(makeCreateEvent({}))
		const session = (await res.json()) as { id: string; name: string; name_source: string }

		expect(session.name).toBe("New chat")
		expect(session.name_source).toBe("pending")
		stmts.deleteSession.run(session.id)
	})
})
