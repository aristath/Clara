import { afterEach, expect, it, vi } from "vitest"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Cookies, RequestEvent } from "../http-kit"

let root: string
const user = "login-test"
async function setup() {
	root = mkdtempSync(join(tmpdir(), "clara-auth-identity-"))
	mkdirSync(join(root, "shared"))
	mkdirSync(join(root, "users", user), { recursive: true })
	writeFileSync(join(root, "shared", "users.json"), JSON.stringify({ users: [{ id: user, label: "Login test" }] }))
	vi.resetModules()
	vi.doMock("./paths.ts", () => ({
		USERS_DIR: join(root, "users"),
		CLARA_DIR: root,
		SHARED_DIR: join(root, "shared"),
		CLARA_SCOPE_ID: "clara",
		GLOBAL_PLAYBOOK_USER_ID: "clara",
		SHARED_MEMORY_USER_ID: "clara",
	}))
	vi.spyOn(console, "warn").mockImplementation(() => undefined)
	const identity = await import("./identity")
	const { identityQuery } = await import("./identity-engine")
	const auth = await import("./auth")
	const { POST } = await import("../../../server/routes/api/auth/login/route")
	const values = new Map<string, string>()
	const cookies: Cookies = {
		get: (name) => values.get(name),
		set: (name, value) => {
			values.set(name, value)
		},
		delete: (name) => {
			values.delete(name)
		},
	}
	const login = () =>
		POST({
			cookies,
			request: new Request("http://local/api/auth/login", {
				method: "POST",
				body: JSON.stringify({ userId: user, pin: "0000" }),
			}),
		} as RequestEvent)
	async function authenticated(response: Response) {
		expect(response.status).toBe(200)
		expect(await response.json()).toEqual({ ok: true, userId: user })
		expect(await auth.authenticatedUserIdFromCookies(cookies)).toBe(user)
	}
	return { identity, identityQuery, login, authenticated }
}
afterEach(() => {
	vi.restoreAllMocks()
	vi.doUnmock("./paths.ts")
	vi.resetModules()
	if (root) rmSync(root, { recursive: true, force: true })
})

it("finishes healthy first-login seeding before issuing usable authentication cookies", async () => {
	const { identity, login, authenticated } = await setup()
	await authenticated(await login())
	expect(identity.getIdentity("soul", user)).not.toBe("")
	expect(identity.listIdentityVersions("soul", user)).toHaveLength(1)
})

it.each([false, true])(
	"authenticates while a prior write recovers (login queued before failure: %s)",
	async (queuedBeforeFailure) => {
		const { identity, identityQuery, login, authenticated } = await setup()
		await identity.seedSoul(user)
		const soul = identity.getIdentity("soul", user)
		const directory = identity.identityDirectory("user", user)
		mkdirSync(directory, { recursive: true })
		chmodSync(directory, 0o500)
		const query = identityQuery.async
		let release!: () => void
		const resumed = new Promise<void>((resolve) => (release = resolve))
		let failures = 0,
			owners = 0,
			saved = false
		vi.spyOn(identityQuery, "async").mockImplementation(async <T>(request: Record<string, unknown>): Promise<T> => {
			const reply = await query<T>(request)
			if (request.op === "owner") owners++
			if (request.op === "publish" && (reply as { errno?: number }).errno === -13) {
				failures++
				if (queuedBeforeFailure && failures === 1) await resumed
			}
			return reply
		})
		const save = identity.saveIdentity("user", "retained edit", 0, user).then(() => {
			saved = true
		})
		let response: Response | undefined
		let pendingLogin: Promise<Response> | undefined
		try {
			await vi.waitFor(() => expect(failures).toBeGreaterThan(0))
			pendingLogin = login().then((value) => {
				response = value
				return value
			})
			if (queuedBeforeFailure) {
				await vi.waitFor(() => expect(owners).toBe(2))
				expect(response).toBeUndefined()
				release()
			}
			await vi.waitFor(() => expect(response).toBeDefined())
			await authenticated(response!)
			expect(saved).toBe(false)
			expect(identity.getIdentity("soul", user)).toBe(soul)
		} finally {
			release()
			chmodSync(directory, 0o700)
			await save
			await pendingLogin
			await identity.seedSoul(user)
		}
		expect(identity.getIdentity("user", user)).toBe("retained edit")
		expect(identity.listIdentityVersions("soul", user)).toHaveLength(1)
	},
)

it("authenticates during a first-seed filesystem outage and seeds once after repair", async () => {
	const { identity, login, authenticated } = await setup()
	const directory = join(root, "users", user)
	chmodSync(directory, 0o500)
	let response: Response | undefined
	const pendingLogin = login().then((value) => {
		response = value
		return value
	})
	try {
		await vi.waitFor(() => expect(response).toBeDefined())
		await authenticated(response!)
		expect(identity.getIdentity("soul", user)).toBe("")
	} finally {
		chmodSync(directory, 0o700)
		await pendingLogin
		await vi.waitFor(() => expect(identity.getIdentity("soul", user)).not.toBe(""))
		await identity.seedSoul(user)
	}
	expect(identity.getIdentity("soul", user)).not.toBe("")
	expect(identity.listIdentityVersions("soul", user)).toHaveLength(1)
})

it("waits for healthy queued work before first-login seeding", async () => {
	const { identity, identityQuery, login, authenticated } = await setup()
	const query = identityQuery.async
	let entered!: () => void, release!: () => void
	const waiting = new Promise<void>((resolve) => (entered = resolve))
	const resumed = new Promise<void>((resolve) => (release = resolve))
	let owners = 0,
		finished = false
	vi.spyOn(identityQuery, "async").mockImplementation(async <T>(request: Record<string, unknown>): Promise<T> => {
		const reply = await query<T>(request)
		if (request.op === "owner") owners++
		if (request.op === "publish" && (request.plan as { target?: string }).target === "user") {
			entered()
			await resumed
		}
		return reply
	})
	const save = identity.saveIdentity("user", "healthy edit", 0, user)
	await waiting
	const pendingLogin = login().then((value) => {
		finished = true
		return value
	})
	try {
		await vi.waitFor(() => expect(owners).toBe(2))
		expect(finished).toBe(false)
		expect(identity.getIdentity("soul", user)).toBe("")
	} finally {
		release()
		await save
		await pendingLogin
	}
	await authenticated(await pendingLogin)
	expect(identity.getIdentity("soul", user)).not.toBe("")
	expect(identity.listIdentityVersions("soul", user)).toHaveLength(1)
})
