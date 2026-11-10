import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest"
import { chmodSync, mkdtempSync, readFileSync, rmSync, renameSync, mkdirSync, readdirSync } from "node:fs"
import { dirname, join } from "node:path"
import { tmpdir } from "node:os"
const fault = vi.hoisted(() => ({ op: "", close: undefined as undefined | (() => Promise<void>) }))
vi.mock("./go-engine.ts", async (original) => {
	const actual = await original<typeof import("./go-engine.ts")>()
	const { startCoreTestOwner } = await import("../../../server/test-core-owner")
	const owner = await startCoreTestOwner()
	fault.close = owner.close
	return {
		...actual,
		createGoQuery: (executable: () => string, script: () => string) => {
			const address = script().endsWith("/core-owner-client.mjs")
				? (JSON.parse(executable()) as { socketPath: string; path: string })
				: undefined
			const native = address?.path === "/_clara/effects"
			const query = actual.createGoQuery(
				() =>
					address
						? JSON.stringify({
								socketPath: native ? owner.nativeSocketPath : owner.socketPath,
								path: address.path,
							})
						: executable(),
				script,
			)
			const wrapped = <T>(input: Record<string, unknown>): T => {
				const result = query<T>(native ? { ...input, _testRoot: dirname(address.socketPath) } : input)
				if (input.op === fault.op) {
					fault.op = ""
					throw new actual.GoTransportError("Reply lost after accepted operation")
				}
				return result
			}
			return Object.assign(wrapped, { async: query.async })
		},
	}
})
import { authCall } from "./auth-engine.ts"
let root: string
const call = <T>(op: string, args: Record<string, unknown> = {}) => authCall<T>(op, args, { root })
const record = (name: string) =>
	JSON.parse(readFileSync(join(root, "shared", name), "utf8")) as {
		revision: number
		nextId: number
		attempts: Record<string, { failures: number }>
		devices: unknown[]
	}
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "auth-client-"))
	fault.op = ""
	call("secret")
})
afterEach(() => {
	vi.restoreAllMocks()
	rmSync(root, { recursive: true, force: true })
})
afterAll(async () => {
	await fault.close?.()
})
it("never replays a login after losing the accepted reply", async () => {
	fault.op = "login"
	expect(() => call("login", { user: "user-1", pin: "1111" })).toThrow("Reply lost")
	const revision = record("auth.json").revision
	await new Promise((resolve) => setTimeout(resolve, 350))
	expect(record("auth.json").revision).toBe(revision)
	expect(record("auth.json").attempts["user-1"].failures).toBe(1)
	expect(call("login", { user: "user-1", pin: "1111" })).toMatchObject({ remainingAttempts: 1 })
})
it("lets the native owner finish a retained publication after a real filesystem outage", async () => {
	const shared = join(root, "shared")
	chmodSync(shared, 0o500)
	try {
		expect(() => call("registerDevice", { pubkey: "key", label: "Phone", user: "user-1" })).toThrow()
	} finally {
		chmodSync(shared, 0o700)
	}
	await vi.waitFor(() => expect(call("findDeviceByPubkey", { pubkey: "key" })).toMatchObject({ id: 1 }))
	expect(record("paired-devices.json")).toMatchObject({ revision: 1, nextId: 2 })
	expect(record("paired-devices.json").devices).toHaveLength(1)
})
it("keeps an accepted revocation after its reply is lost without revising it again", async () => {
	const id = call<number>("registerDevice", { pubkey: "key", label: "Phone", user: "user-1" })
	fault.op = "revokeDevice"
	expect(() => call("revokeDevice", { id })).toThrow("Reply lost")
	const before = readFileSync(join(root, "shared", "paired-devices.json"), "utf8")
	expect(call("deviceBinding", { id })).toBeNull()
	await new Promise((resolve) => setTimeout(resolve, 350))
	expect(readFileSync(join(root, "shared", "paired-devices.json"), "utf8")).toBe(before)
})
it("keeps first-publication directory identity at the Go owner despite a lost client reply", () => {
	rmSync(root, { recursive: true, force: true })
	root = mkdtempSync(join(tmpdir(), "auth-first-profile-"))
	fault.op = "updateProfile"
	expect(() => call("updateProfile", { user: "user-1", input: { pin: "1234" } })).toThrow("Reply lost")
	const shared = join(root, "shared"),
		retained = join(root, "retained")
	renameSync(shared, retained)
	mkdirSync(shared)
	expect(() => call("secret")).toThrow("Runtime directory changed")
	expect(readdirSync(shared)).toEqual([])
	rmSync(shared, { recursive: true })
	renameSync(retained, shared)
	expect(call("updateProfile", { user: "user-1", input: { label: "Recovered" } })).toMatchObject({
		label: "Recovered",
		pinConfigured: true,
	})
	expect(call("login", { user: "user-1", pin: "1234" })).toEqual({ ok: true, userId: "user-1" })
})
