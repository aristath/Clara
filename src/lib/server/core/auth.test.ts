import { beforeEach, afterEach, expect, it, vi } from "vitest"
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { spawnSync } from "node:child_process"
import { tmpdir } from "node:os"
import { createHash, createHmac } from "node:crypto"
import type { Cookies } from "$lib/server/http-kit"
const state = vi.hoisted(() => ({ root: "" }))
const seedSoul = vi.hoisted(() => vi.fn())
vi.mock("./identity", () => ({ seedSoul }))
vi.mock("./auth-engine.ts", async (original) => {
	const actual = await original<typeof import("./auth-engine.ts")>()
	return {
		...actual,
		authCall: <T>(op: string, args: Record<string, unknown> = {}) =>
			actual.authCall<T>(op, args, { root: state.root }),
	}
})
import { authCall } from "./auth-engine.ts"
import * as auth from "./auth"
const saved = () =>
	JSON.parse(readFileSync(join(state.root, "shared", "auth.json"), "utf8")) as {
		attempts: Record<string, { failures: number }>
	}
const cookies = (value: string) => ({ get: (name: string) => (name === "clara_auth" ? value : undefined) }) as Cookies
function reopen(op: string, args: Record<string, unknown> = {}) {
	const result = spawnSync(".bin/auth", [], {
		input: JSON.stringify({ id: 1, request: { root: state.root, defaultUser: "user-1", op, ...args } }) + "\n",
		encoding: "utf8",
	})
	expect(result.status).toBe(0)
	const reply = (JSON.parse(result.stdout) as { reply: { value: { error?: string; result: unknown } } }).reply.value
	expect(reply.error).toBeUndefined()
	return reply.result
}
beforeEach(() => {
	state.root = mkdtempSync(join(tmpdir(), "clara-auth-"))
	mkdirSync(join(state.root, "shared"))
	writeFileSync(
		join(state.root, "shared", "users.json"),
		JSON.stringify({
			users: [
				{ id: "user-1", label: "John" },
				{ id: "user-2", label: "Mary" },
			],
		}),
	)
	seedSoul.mockReset().mockResolvedValue(undefined)
})
afterEach(() => {
	vi.restoreAllMocks()
	rmSync(state.root, { recursive: true, force: true })
})
it("accepts the default PIN and initializes identity only after successful login", async () => {
	expect((await auth.loginWithPin("user-1", "1111")).ok).toBe(false)
	expect(seedSoul).not.toHaveBeenCalled()
	expect(await auth.loginWithPin("user-1", "0000")).toEqual({ ok: true, userId: "user-1" })
	expect(seedSoul).toHaveBeenCalledWith("user-1", expect.any(Function))
	seedSoul.mockRejectedValueOnce(new Error("disk unavailable"))
	const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined)
	expect((await auth.loginWithPin("user-1", "0000")).ok).toBe(true)
	expect(warning).toHaveBeenCalledWith("SOUL initialization deferred:", "disk unavailable")
})
it("lets login finish during identity recovery and handles a later seed rejection", async () => {
	let reject!: (error: Error) => void
	seedSoul.mockImplementationOnce((_user: string, deferred: () => void) => {
		deferred()
		return new Promise<void>((_resolve, r) => {
			reject = r
		})
	})
	const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined)
	expect((await auth.loginWithPin("user-1", "0000")).ok).toBe(true)
	reject(new Error("seed needs repair"))
	await vi.waitFor(() => expect(warning).toHaveBeenCalledWith("SOUL initialization deferred:", "seed needs repair"))
})
it("retains per-user lockouts through worker restart and expiry", async () => {
	const results = await Promise.all([1000, 2000, 3000].map((now) => auth.loginWithPin("user-1", "1111", now)))
	expect(results[0]).toMatchObject({ status: "invalid", remainingAttempts: 2 })
	expect(results[2]).toMatchObject({ status: "locked", remainingAttempts: 0, lockedUntil: 10803000 })
	expect(reopen("login", { user: "user-1", pin: "0000", loginNow: 4000 })).toMatchObject({ status: "locked" })
	expect(await auth.loginWithPin("user-1", "0000", 4000)).toMatchObject({ ok: false, status: "locked" })
	expect(await auth.loginWithPin("user-2", "0000", 4000)).toEqual({ ok: true, userId: "user-2" })
	expect(saved().attempts["user-1"].failures).toBe(3)
	expect(await auth.loginWithPin("user-1", "0000", 10803001)).toEqual({ ok: true, userId: "user-1" })
	expect(saved().attempts["user-1"]).toBeUndefined()
})
it("stores a compatible salted PIN and retains it through label-only changes", async () => {
	expect(await auth.updateCurrentUserProfile("user-1", { label: " Updated ", pin: "1234" })).toEqual({
		id: "user-1",
		label: "Updated",
		pinConfigured: true,
	})
	const before = (
		JSON.parse(readFileSync(join(state.root, "shared", "users.json"), "utf8")) as {
			users: { id: string; pinHash: string; pinSalt: string }[]
		}
	).users.find((p: { id: string }) => p.id === "user-1")!
	expect(before.pinHash).not.toBe("1234")
	expect(before.pinHash).toBe(createHash("sha256").update(`${before.pinSalt}:1234`).digest("base64url"))
	await auth.updateCurrentUserProfile("user-1", { label: "Renamed", pin: "" })
	const after = (
		JSON.parse(readFileSync(join(state.root, "shared", "users.json"), "utf8")) as {
			users: { id: string; pinHash: string; pinSalt: string }[]
		}
	).users.find((p: { id: string }) => p.id === "user-1")!
	expect(after.pinHash).toBe(before.pinHash)
	expect(after.pinSalt).toBe(before.pinSalt)
	expect(await auth.loginWithPin("user-1", "1234")).toEqual({ ok: true, userId: "user-1" })
	expect((await auth.loginWithPin("user-1", "0000")).ok).toBe(false)
	await expect(auth.loginWithPin("user-1", 1234)).rejects.toThrow("PIN must be 4 digits")
})
it("validates existing cookies and issued cookies with the unchanged secret after worker restart", async () => {
	const secret = authCall<string>("secret")
	const body = "user-1.9999999999999.existing-nonce"
	const cookie = body + "." + createHmac("sha256", secret).update(body).digest("base64url")
	expect(reopen("secret")).toBe(secret)
	expect(await auth.authenticatedUserIdFromCookies(cookies(cookie), 1000)).toBe("user-1")
	expect(await auth.authenticatedUserIdFromCookies(cookies(cookie + "invalid"), 1000)).toBeNull()
	const issued = new Map<string, string>()
	auth.setAuthCookies(
		{ set: (key: string, value: string) => issued.set(key, value) } as unknown as Cookies,
		"user-1",
		1000,
	)
	expect(await auth.authenticatedUserIdFromCookies(cookies(issued.get("clara_auth")!), 2000)).toBe("user-1")
	expect(await auth.authenticatedUserIdFromCookies(cookies(issued.get("clara_auth")!), 9999999999999)).toBeNull()
	expect(authCall("secret")).toBe(secret)
})
it("isolates damaged browser authentication state from device records", async () => {
	authCall("secret")
	writeFileSync(join(state.root, "shared", "auth.json"), "invalid")
	expect(await auth.authenticatedUserIdFromCookies(cookies("user-1.9999999999999.nonce.signature"), 1000)).toBeNull()
	await expect(auth.loginWithPin("user-1", "0000", 1000)).rejects.toThrow("Security state unavailable")
	expect(authCall("listDevices")).toEqual([])
})

it("fails browser authentication closed when configured profiles disappear", async () => {
	const issued = new Map<string, string>()
	auth.setAuthCookies(
		{ set: (key: string, value: string) => issued.set(key, value) } as unknown as Cookies,
		"user-1",
		1000,
	)
	expect(await auth.authenticatedUserIdFromCookies(cookies(issued.get("clara_auth")!), 2000)).toBe("user-1")
	rmSync(join(state.root, "shared", "users.json"))
	expect(await auth.authenticatedUserIdFromCookies(cookies(issued.get("clara_auth")!), 2000)).toBeNull()
	await expect(auth.loginWithPin("user-1", "0000", 2000)).rejects.toThrow("Profile state unavailable")
	expect(authCall("listDevices")).toEqual([])
})
