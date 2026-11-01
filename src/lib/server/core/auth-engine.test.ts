import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { mkdtempSync, readFileSync, rmSync, renameSync, mkdirSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
const fault = vi.hoisted(() => ({ mode: "" }))
vi.mock("./go-engine.ts", async (original) => {
	const actual = await original<typeof import("./go-engine.ts")>()
	return {
		...actual,
		createGoQuery: (...args: Parameters<typeof actual.createGoQuery>) => {
			const query = actual.createGoQuery(...args)
			const wrapped = <T>(input: Record<string, unknown>): T => {
				if (input.op === "publish" && fault.mode) {
					const mode = fault.mode
					fault.mode = ""
					if (mode === "pre") return { error: "disk unavailable", retryable: true } as T
					const result = query<T>(input)
					if (mode === "lost") throw new actual.GoTransportError("Reply lost after publication")
					return { ...result, error: "directory flush unavailable", pending: true, retryable: true }
				}
				return query<T>(input)
			}
			return Object.assign(wrapped, { async: query.async })
		},
	}
})
import { authCall } from "./auth-engine.ts"
let root: string
const call = <T>(op: string, args: Record<string, unknown> = {}) => authCall<T>(op, args, { root })
const auth = () =>
	JSON.parse(readFileSync(join(root, "shared", "auth.json"), "utf8")) as {
		revision: number
		attempts: Record<string, { failures: number }>
	}
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "auth-bridge-"))
	call("secret")
})
afterEach(() => {
	vi.restoreAllMocks()
	rmSync(root, { recursive: true, force: true })
})
it("retains a lost login outcome and retries publication without counting the failure twice", async () => {
	fault.mode = "lost"
	expect(() => call("login", { user: "user-1", pin: "1111" })).toThrow("Reply lost")
	const revision = auth().revision
	await new Promise((resolve) => setTimeout(resolve, 350))
	expect(auth().revision).toBe(revision)
	expect(auth().attempts["user-1"].failures).toBe(1)
	expect(call("login", { user: "user-1", pin: "1111" })).toMatchObject({ remainingAttempts: 1 })
})
it("retries a pre-publication failure while preserving the prepared device credential", async () => {
	fault.mode = "pre"
	expect(() => call("registerDevice", { pubkey: "key", label: "Phone", user: "user-1" })).toThrow("disk unavailable")
	await vi.waitFor(() => expect(call("findDeviceByPubkey", { pubkey: "key" })).toMatchObject({ id: 1 }))
	const record = JSON.parse(readFileSync(join(root, "shared", "paired-devices.json"), "utf8")) as {
		revision: number
		nextId: number
		devices: unknown[]
	}
	expect(record.revision).toBe(1)
	expect(record.nextId).toBe(2)
	expect(record.devices).toHaveLength(1)
})
it("returns an applied revocation and confirms its flush without revising the record again", async () => {
	const id = call<number>("registerDevice", { pubkey: "key", label: "Phone", user: "user-1" })
	vi.spyOn(console, "warn").mockImplementation(() => undefined)
	fault.mode = "flush"
	expect(call("revokeDevice", { id })).toBe(true)
	expect(call("findDeviceByPubkey", { pubkey: "key" })).toBeNull()
	const path = join(root, "shared", "paired-devices.json"),
		before = readFileSync(path, "utf8")
	await new Promise((resolve) => setTimeout(resolve, 350))
	expect(readFileSync(path, "utf8")).toBe(before)
	expect(call("deviceSessionSecret", { id })).toBeNull()
})

it("binds a first profile publication to its directory before a reply can be lost", () => {
	rmSync(root, { recursive: true, force: true })
	root = mkdtempSync(join(tmpdir(), "auth-first-profile-"))
	fault.mode = "lost"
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
