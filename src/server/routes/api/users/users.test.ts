import { describe, expect, it, vi, beforeEach } from "vitest"

const ensureUserDirMock = vi.hoisted(() => vi.fn())
const loadProfilesMock = vi.hoisted(() => vi.fn())
const requireUserIdMock = vi.hoisted(() => vi.fn((value: string) => value.trim().toLowerCase()))
const isReservedUserIdMock = vi.hoisted(() => vi.fn((value: string) => value === "clara"))
const saveProfilesMock = vi.hoisted(() => vi.fn())
const loginWithPinMock = vi.hoisted(() => vi.fn())
const setAuthCookiesMock = vi.hoisted(() => vi.fn())
const seedSoulMock = vi.hoisted(() => vi.fn())

vi.mock("$lib/server/core/identity", () => ({ seedSoul: seedSoulMock }))

vi.mock("$lib/server/core/users", () => ({
	ensureUserDir: ensureUserDirMock,
	isReservedUserId: isReservedUserIdMock,
	loadProfiles: loadProfilesMock,
	requireUserId: requireUserIdMock,
	saveProfiles: saveProfilesMock,
}))

vi.mock("$lib/server/core/auth", () => ({
	loginWithPin: loginWithPinMock,
	setAuthCookies: setAuthCookiesMock,
}))

const usersRoute = await import("./route")
const activeRoute = await import("./active/route")

beforeEach(() => {
	ensureUserDirMock.mockReset()
	loadProfilesMock.mockReset()
	requireUserIdMock.mockReset()
	isReservedUserIdMock.mockClear()
	saveProfilesMock.mockReset()
	loginWithPinMock.mockReset()
	setAuthCookiesMock.mockReset()
	seedSoulMock.mockReset()

	loadProfilesMock.mockResolvedValue([{ id: "user-1", label: "User-1" }])
	loginWithPinMock.mockResolvedValue({ ok: true, userId: "user-1" })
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
	it("initializes a new profile's SOUL", async () => {
		await usersRoute.POST({ request: request({ id: "new-person", label: "New Person" }) } as unknown as Parameters<
			typeof usersRoute.POST
		>[0])
		expect(seedSoulMock).toHaveBeenCalledWith("new-person")
		expect(ensureUserDirMock).toHaveBeenCalledWith("new-person")
	})
	it("rejects empty create requests instead of creating a fallback user", async () => {
		await expect(
			usersRoute.POST({
				request: request({}),
			} as unknown as Parameters<typeof usersRoute.POST>[0]),
		).rejects.toMatchObject({ status: 400 })

		expect(saveProfilesMock).not.toHaveBeenCalled()
		expect(ensureUserDirMock).not.toHaveBeenCalled()
	})

	it("rejects non-string create ids", async () => {
		await expect(
			usersRoute.POST({
				request: request({ id: 42 }),
			} as unknown as Parameters<typeof usersRoute.POST>[0]),
		).rejects.toMatchObject({ status: 400 })

		expect(saveProfilesMock).not.toHaveBeenCalled()
		expect(ensureUserDirMock).not.toHaveBeenCalled()
	})

	it("rejects Clara's reserved internal scope", async () => {
		await expect(
			usersRoute.POST({
				request: request({ id: "clara" }),
			} as unknown as Parameters<typeof usersRoute.POST>[0]),
		).rejects.toMatchObject({ status: 400 })

		expect(saveProfilesMock).not.toHaveBeenCalled()
		expect(ensureUserDirMock).not.toHaveBeenCalled()
	})

	it("rejects empty active-user requests before setting cookies", async () => {
		loginWithPinMock.mockRejectedValueOnce(new Error("userId is required"))

		await expect(
			activeRoute.POST({
				request: request({ userId: "" }),
				cookies: { get: vi.fn(), set: vi.fn() },
			} as unknown as Parameters<typeof activeRoute.POST>[0]),
		).rejects.toMatchObject({ status: 400 })

		expect(loadProfilesMock).not.toHaveBeenCalled()
		expect(ensureUserDirMock).not.toHaveBeenCalled()
		expect(setAuthCookiesMock).not.toHaveBeenCalled()
	})
})
