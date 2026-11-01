import { beforeEach, describe, expect, it, vi } from "vitest"

const appSettings = vi.hoisted(() => new Map<string, unknown>())
const recordsState = vi.hoisted(() => ({
	records: [{ id: "ari", label: "Ari" }] as { id: string; label: string; pinHash?: string; pinSalt?: string }[],
}))
const ensureUserDirMock = vi.hoisted(() => vi.fn())
const seedSoulMock = vi.hoisted(() => vi.fn())
vi.mock("./identity", () => ({ seedSoul: seedSoulMock }))
const saveProfileRecordsMock = vi.hoisted(() =>
	vi.fn((records: typeof recordsState.records) => {
		recordsState.records = records
		return Promise.resolve()
	}),
)

vi.mock("./auth-storage", () => ({
	getSecurityFiles: () => ({
		readAuth: () => ({
			secret: appSettings.get("secret") ?? null,
			attempts: structuredClone(appSettings.get("attempts") ?? {}),
		}),
		updateAuth: (edit: (record: { secret: unknown; attempts: unknown }) => void) => {
			const record = {
				secret: appSettings.get("secret") ?? null,
				attempts: structuredClone(appSettings.get("attempts") ?? {}),
			}
			edit(record)
			appSettings.set("secret", record.secret)
			appSettings.set("attempts", record.attempts)
		},
	}),
}))

vi.mock("./users.ts", () => ({
	ensureUserDir: ensureUserDirMock,
	loadProfileRecords: () => recordsState.records,
	requireUserId: (value: string, field = "userId") => {
		const cleaned = value.trim().toLowerCase()
		if (!cleaned) throw new Error(`${field} is required`)
		return cleaned
	},
	saveProfileRecords: saveProfileRecordsMock,
}))

const auth = await import("./auth")

it("seeds a SOUL only after successful authentication and keeps login available if seeding needs repair", async () => {
	seedSoulMock.mockReset().mockResolvedValue(undefined)
	expect((await auth.loginWithPin("ari", "1111")).ok).toBe(false)
	expect(seedSoulMock).not.toHaveBeenCalled()
	expect((await auth.loginWithPin("ari", "0000")).ok).toBe(true)
	expect(seedSoulMock).toHaveBeenCalledWith("ari", expect.any(Function))
	seedSoulMock.mockRejectedValueOnce(new Error("disk unavailable"))
	const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined)
	try {
		expect((await auth.loginWithPin("ari", "0000")).ok).toBe(true)
		expect(warning).toHaveBeenCalledWith("SOUL initialization deferred:", "disk unavailable")
	} finally {
		warning.mockRestore()
	}
})

it("handles a seed rejection after recovery has already let login finish", async () => {
	let rejectSeed!: (error: Error) => void
	seedSoulMock.mockImplementationOnce((_user: string, onDeferred: () => void) => {
		onDeferred()
		return new Promise<void>((_resolve, reject) => {
			rejectSeed = reject
		})
	})
	const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined)
	try {
		expect((await auth.loginWithPin("ari", "0000")).ok).toBe(true)
		rejectSeed(new Error("seed needs repair"))
		await vi.waitFor(() =>
			expect(warning).toHaveBeenCalledWith("SOUL initialization deferred:", "seed needs repair"),
		)
	} finally {
		warning.mockRestore()
	}
})

beforeEach(() => {
	appSettings.clear()
	recordsState.records = [{ id: "ari", label: "Ari" }]
	ensureUserDirMock.mockClear()
	seedSoulMock.mockReset().mockResolvedValue(undefined)
	saveProfileRecordsMock.mockClear()
})

describe("PIN auth", () => {
	it("accepts the default PIN when a profile has no stored PIN", async () => {
		await expect(auth.loginWithPin("ari", "0000")).resolves.toEqual({ ok: true, userId: "ari" })
		expect(ensureUserDirMock).toHaveBeenCalledWith("ari")
	})

	it("locks a user for three hours after three wrong PINs", async () => {
		await expect(auth.loginWithPin("ari", "1111", 1_000)).resolves.toMatchObject({
			ok: false,
			status: "invalid",
			remainingAttempts: 2,
		})
		await auth.loginWithPin("ari", "2222", 2_000)
		const third = await auth.loginWithPin("ari", "3333", 3_000)

		expect(third).toMatchObject({
			ok: false,
			status: "locked",
			remainingAttempts: 0,
		})
		if (third.ok) throw new Error("expected lockout")
		expect(third.lockedUntil).toBe(3_000 + 3 * 60 * 60 * 1000)

		await expect(auth.loginWithPin("ari", "0000", 4_000)).resolves.toMatchObject({
			ok: false,
			status: "locked",
			remainingAttempts: 0,
		})
	})

	it("stores a hashed profile PIN and uses it for later login", async () => {
		const profile = await auth.updateCurrentUserProfile("ari", { label: "Ari", pin: "1234" })

		expect(profile).toMatchObject({ id: "ari", label: "Ari", pinConfigured: true })
		expect(recordsState.records[0]?.pinHash).toBeTruthy()
		expect(recordsState.records[0]?.pinHash).not.toBe("1234")
		await expect(auth.loginWithPin("ari", "1234")).resolves.toEqual({ ok: true, userId: "ari" })
		await expect(auth.loginWithPin("ari", "0000")).resolves.toMatchObject({ ok: false })
	})
})
