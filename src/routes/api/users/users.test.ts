import { describe, expect, it, vi, beforeEach } from "vitest"

const ensureUserDirMock = vi.hoisted(() => vi.fn())
const loadProfilesMock = vi.hoisted(() => vi.fn())
const requireUserIdMock = vi.hoisted(() => vi.fn((value: string) => value.trim().toLowerCase()))
const saveProfilesMock = vi.hoisted(() => vi.fn())

vi.mock("$lib/server/core/users", () => ({
	ensureUserDir: ensureUserDirMock,
	loadProfiles: loadProfilesMock,
	requireUserId: requireUserIdMock,
	saveProfiles: saveProfilesMock,
}))

const usersRoute = await import("./+server")
const activeRoute = await import("./active/+server")

beforeEach(() => {
	ensureUserDirMock.mockReset()
	loadProfilesMock.mockReset()
	requireUserIdMock.mockReset()
	saveProfilesMock.mockReset()

	loadProfilesMock.mockResolvedValue([{ id: "user-1", label: "User-1" }])
	requireUserIdMock.mockImplementation((value: string) => {
		const id = value.trim().toLowerCase()
		if (!id) throw new Error("user id is required")
		return id
	})
})

function request(body: unknown): Request {
	return new Request("http://test/api/users", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	})
}

describe("users API", () => {
	it("rejects empty create requests instead of creating a fallback user", async () => {
		await expect(usersRoute.POST({
			request: request({}),
		} as Parameters<typeof usersRoute.POST>[0])).rejects.toMatchObject({ status: 400 })

		expect(saveProfilesMock).not.toHaveBeenCalled()
		expect(ensureUserDirMock).not.toHaveBeenCalled()
	})

	it("rejects non-string create ids", async () => {
		await expect(usersRoute.POST({
			request: request({ id: 42 }),
		} as Parameters<typeof usersRoute.POST>[0])).rejects.toMatchObject({ status: 400 })

		expect(saveProfilesMock).not.toHaveBeenCalled()
		expect(ensureUserDirMock).not.toHaveBeenCalled()
	})

	it("rejects empty active-user requests before profile lookup", async () => {
		await expect(activeRoute.POST({
			request: request({ userId: "" }),
			cookies: { set: vi.fn() },
		} as unknown as Parameters<typeof activeRoute.POST>[0])).rejects.toMatchObject({ status: 400 })

		expect(loadProfilesMock).not.toHaveBeenCalled()
		expect(ensureUserDirMock).not.toHaveBeenCalled()
	})
})
