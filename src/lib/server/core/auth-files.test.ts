import { createHmac } from "node:crypto"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { beforeEach, afterEach, expect, it, vi } from "vitest"
import type { Cookies } from "$lib/server/http-kit"
import { SecurityFiles } from "./security-records"

const state = vi.hoisted(() => ({ files: null as SecurityFiles | null }))
vi.mock("./auth-storage", () => ({ getSecurityFiles: () => state.files! }))
vi.mock("./identity", () => ({ seedSoul: vi.fn().mockResolvedValue(undefined) }))
vi.mock("./users.ts", () => ({
	ensureUserDir: vi.fn(),
	requireUserId: (id: string) => id,
	loadProfileRecords: () =>
		Promise.resolve([
			{ id: "user-1", label: "User-1" },
			{ id: "user-2", label: "User-2" },
		]),
	saveProfileRecords: vi.fn(),
}))
import { authenticatedUserIdFromCookies, loginWithPin, setAuthCookies } from "./auth"
let root: string
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "clara-auth-files-"))
	state.files = new SecurityFiles(root)
})
afterEach(() => {
	vi.restoreAllMocks()
	rmSync(root, { recursive: true, force: true })
})
const cookies = (value: string) => ({ get: (name: string) => (name === "clara_auth" ? value : undefined) }) as Cookies

it("validates a preexisting cookie with the same signing secret after restart", async () => {
	const secret = state.files!.readAuth().secret!
	const body = "user-1.9999999999999.existing-nonce"
	const cookie = body + "." + createHmac("sha256", secret).update(body).digest("base64url")
	state.files = new SecurityFiles(root)
	expect(await authenticatedUserIdFromCookies(cookies(cookie), 1000)).toBe("user-1")
	expect(await authenticatedUserIdFromCookies(cookies(cookie + "invalid"), 1000)).toBeNull()
	const issued = new Map<string, string>()
	setAuthCookies({ set: (key: string, value: string) => issued.set(key, value) } as unknown as Cookies, "user-1", 1000)
	expect(await authenticatedUserIdFromCookies(cookies(issued.get("clara_auth")!), 2000)).toBe("user-1")
	expect(await authenticatedUserIdFromCookies(cookies(issued.get("clara_auth")!), 9999999999999)).toBeNull()
})
it("persists lockouts per user through restart, expiry and successful login", async () => {
	await Promise.all([
		loginWithPin("user-1", "1111", 1000),
		loginWithPin("user-1", "1111", 2000),
		loginWithPin("user-1", "1111", 3000),
	])
	state.files = new SecurityFiles(root)
	expect(await loginWithPin("user-1", "0000", 4000)).toMatchObject({ ok: false, status: "locked" })
	expect(await loginWithPin("user-2", "0000", 4000)).toEqual({ ok: true, userId: "user-2" })
	expect(state.files.readAuth().attempts["user-1"].failures).toBe(3)
	expect(await loginWithPin("user-1", "0000", 3000 + 3 * 60 * 60 * 1000 + 1)).toEqual({ ok: true, userId: "user-1" })
	expect(new SecurityFiles(root).readAuth().attempts["user-1"]).toBeUndefined()
})
it("rejects only browser authentication when its saved state is unreadable", async () => {
	state.files!.readAuth()
	writeFileSync(state.files!.path("auth"), "invalid")
	state.files = new SecurityFiles(root)
	expect(await authenticatedUserIdFromCookies(cookies("user-1.9999999999999.nonce.signature"), 1000)).toBeNull()
	await expect(loginWithPin("user-1", "0000", 1000)).rejects.toThrow("Security state unavailable")
	expect(state.files.readDevices().devices).toEqual([])
})
