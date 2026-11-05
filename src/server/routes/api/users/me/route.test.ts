import { beforeEach, expect, it, vi } from "vitest"
const update = vi.hoisted(() => vi.fn())
vi.mock("$lib/server/core/auth", () => ({ currentUserProfileDetails: vi.fn(), updateCurrentUserProfile: update }))
import { PUT } from "./route"
const save = (body: object) =>
	PUT({
		locals: { userId: "bob" },
		request: new Request("http://test/api/users/me", {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
		}),
	} as Parameters<typeof PUT>[0])
beforeEach(() => {
	update.mockReset()
	update.mockResolvedValue({ id: "bob", label: "Bob", pinConfigured: true })
})
it("rejects a stale profile before writing a name or PIN", async () => {
	await expect(save({ expectedUserId: "ari", label: "New", pin: "1234" })).rejects.toMatchObject({ status: 409 })
	expect(update).not.toHaveBeenCalled()
})
it("saves to the authenticated profile and preserves existing clients", async () => {
	for (const expectedUserId of ["bob", undefined]) {
		const response = await save({ expectedUserId, label: "Bob", pin: "1234" })
		expect(response.status).toBe(200)
		expect(update).toHaveBeenLastCalledWith("bob", { label: "Bob", pin: "1234" })
	}
})
