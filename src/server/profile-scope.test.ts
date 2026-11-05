import { beforeEach, expect, it, vi } from "vitest"
const mocks = vi.hoisted((): { user: string | null; create: ReturnType<typeof vi.fn> } => ({
	user: "bob",
	create: vi.fn(),
}))
vi.mock("$lib/server/core/auth", async (original) => ({
	...(await original<typeof import("$lib/server/core/auth")>()),
	authenticatedUserIdFromCookies: () => Promise.resolve(mocks.user),
}))
vi.mock("$lib/server/core/users", async (original) => ({
	...(await original<typeof import("$lib/server/core/users")>()),
	currentUserId: () => "bob",
	runWithUserContext: (_id: string, work: () => unknown) => work(),
}))
vi.mock("$lib/server/playbooks/definitions", async (original) => ({
	...(await original<typeof import("$lib/server/playbooks/definitions")>()),
	createPlaybook: mocks.create,
}))
import { createApp } from "./app"
import { EXPECTED_USER_HEADER } from "@clara/shared"
beforeEach(() => {
	mocks.user = "bob"
	mocks.create.mockReset()
	mocks.create.mockReturnValue({ id: "fixture", name: "Fixture", enabled: false, schedule: null, steps: [] })
})
function create(expected?: string) {
	return createApp().request("http://test/api/playbooks", {
		method: "POST",
		headers: { "Content-Type": "application/json", ...(expected ? { [EXPECTED_USER_HEADER]: expected } : {}) },
		body: JSON.stringify({ name: "Fixture" }),
	})
}
it("rejects a switched-profile request before its side effect", async () => {
	const response = await create("ari")
	expect(response.status).toBe(409)
	expect(mocks.create).not.toHaveBeenCalled()
})
it("accepts matching scopes and existing unscoped clients", async () => {
	expect((await create("bob")).status).toBe(201)
	expect((await create()).status).toBe(201)
	expect(mocks.create).toHaveBeenCalledTimes(2)
})
it("never treats a claimed profile as authentication", async () => {
	mocks.user = null
	expect((await create("bob")).status).toBe(401)
	expect(mocks.create).not.toHaveBeenCalled()
})
