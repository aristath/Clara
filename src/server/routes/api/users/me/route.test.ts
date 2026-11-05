import { beforeEach, expect, it, vi } from "vitest"
const update = vi.hoisted(() => vi.fn())
vi.mock("$lib/server/core/auth", () => ({ currentUserProfileDetails: vi.fn(), updateCurrentUserProfile: update }))
import { PUT } from "./route"
const save = (body: object) =>
	PUT({
		locals: { userId: "user-2" },
		request: new Request("http://test/api/users/me", {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
		}),
	} as Parameters<typeof PUT>[0])
beforeEach(() => {
	update.mockReset()
	update.mockResolvedValue({ id: "user-2", label: "Mary", pinConfigured: true })
})
it("rejects a stale profile before writing a name or PIN", async () => {
	await expect(save({ expectedUserId: "user-1", label: "New", pin: "1234" })).rejects.toMatchObject({ status: 409 })
	expect(update).not.toHaveBeenCalled()
})
it("saves to the authenticated profile and preserves existing clients", async () => {
	for (const expectedUserId of ["user-2", undefined]) {
		const response = await save({ expectedUserId, label: "Mary", pin: "1234" })
		expect(response.status).toBe(200)
		expect(update).toHaveBeenLastCalledWith("user-2", { label: "Mary", pin: "1234" })
	}
})
