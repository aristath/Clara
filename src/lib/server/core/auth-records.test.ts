import { beforeEach, afterEach, expect, it } from "vitest"
import {
	mkdtempSync,
	renameSync,
	readFileSync,
	writeFileSync,
	rmSync,
	statSync,
	readdirSync,
	symlinkSync,
	mkdirSync,
} from "node:fs"
import { join } from "node:path"
import { spawnSync } from "node:child_process"
import { tmpdir } from "node:os"
import { authCall } from "./auth-engine.ts"
import { buildPairedDevicesStore } from "../mobile/devices-test-support"
let root: string
const path = (name: string) => join(root, "shared", name)
const json = <T>(name: string) => JSON.parse(readFileSync(path(name), "utf8")) as T
const call = <T>(op: string, args: Record<string, unknown> = {}) => authCall<T>(op, args, { root })
function reopen(op: string, args: Record<string, unknown> = {}) {
	const result = spawnSync(".bin/auth", [], {
		input: JSON.stringify({ id: 1, request: { root: root, defaultUser: "user-1", op, ...args } }) + "\n",
		encoding: "utf8",
	})
	expect(result.status).toBe(0)
	const reply = (JSON.parse(result.stdout) as { reply: { value: { error?: string; result: unknown } } }).reply.value
	expect(reply.error).toBeUndefined()
	return reply.result
}
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "clara-auth-records-"))
})
afterEach(() => {
	rmSync(root, { recursive: true, force: true })
})
it("initializes private records once and preserves the signing secret across restart", () => {
	const secret = call<string>("secret")
	expect(secret).toHaveLength(43)
	expect(reopen("secret")).toBe(secret)
	expect(call("secret")).toBe(secret)
	for (const name of ["auth.json", "paired-devices.json", "security.initialized"])
		expect(statSync(path(name)).mode & 0o777).toBe(0o600)
})
it("never regenerates lost security records or credentials", () => {
	call("secret")
	rmSync(path("auth.json"))
	rmSync(path("paired-devices.json"))
	expect(() => call("secret")).toThrow("Security state unavailable")
	expect(statSync(path("security.initialized")).mode & 0o777).toBe(0o600)
})
it("preserves device ownership, metadata, ID high-water marks and credential-free views", () => {
	const store = buildPairedDevicesStore(root)
	const a = store.registerDevice("a", "A", "user-1")!,
		b = store.registerDevice("b", "B", "user-2")!
	const oldToken = json<{ devices: { id: number; token: string }[] }>("paired-devices.json").devices.find(
		(d) => d.id === a,
	)!.token
	const oldBinding = store.deviceBinding(a)!.binding
	expect("deviceSessionSecret" in store).toBe(false)
	store.touchLastSeen("a")
	expect(store.listDevices("user-1")).toHaveLength(1)
	expect(store.getDevice(a)?.lastSeen).toBeTypeOf("number")
	expect(JSON.stringify(store.listDevices())).not.toContain(oldToken)
	store.revokeDeviceByPubkey("a")
	expect(store.deviceBinding(a)).toBeNull()
	expect(store.repairDevice("a", "Updated", "user-1")).toBe(true)
	expect(store.deviceBinding(a)?.binding).not.toBe(oldBinding)
	const registry = json<{ devices: { id: number }[] }>("paired-devices.json")
	registry.devices = registry.devices.filter((d: { id: number }) => d.id !== b)
	writeFileSync(path("paired-devices.json"), JSON.stringify(registry))
	expect(store.registerDevice("c", "C", "user-1")).toBeGreaterThan(b)
	expect(reopen("getDevice", { id: a })).toMatchObject({ label: "Updated" })
	expect(store.getDevice(a)?.label).toBe("Updated")
})
it("notices external edits and preserves malformed records without creating copies", () => {
	const original = call("secret")
	const record = json<{ secret: string }>("auth.json")
	record.secret = "external-secret-01234567890123456789012"
	writeFileSync(path("auth.json"), JSON.stringify(record))
	expect(call("secret")).not.toBe(original)
	writeFileSync(path("auth.json"), "{ damaged")
	expect(() => call("secret")).toThrow("Security state unavailable")
	expect(readFileSync(path("auth.json"), "utf8")).toBe("{ damaged")
	expect(call("listDevices")).toEqual([])
	expect(readdirSync(join(root, "shared")).sort()).toEqual([
		"auth.json",
		"paired-devices.json",
		"security.initialized",
	])
})
it("never restores revoked access when device state disappears", () => {
	const store = buildPairedDevicesStore(root),
		id = store.registerDevice("key", "Phone", "user-1")!
	store.revokeDevice(id)
	rmSync(path("paired-devices.json"))
	expect(() => store.findDeviceByPubkey("key")).toThrow("Security state unavailable")
	expect(call("secret")).toBeTruthy()
})
it("rejects symlink records and parents without modifying targets", () => {
	call("secret")
	const target = join(root, "outside")
	writeFileSync(target, "untouched")
	rmSync(path("auth.json"))
	symlinkSync(target, path("auth.json"))
	expect(() => call("secret")).toThrow()
	expect(readFileSync(target, "utf8")).toBe("untouched")
	rmSync(join(root, "shared"), { recursive: true })
	const outside = join(root, "external")
	mkdirSync(outside)
	symlinkSync(outside, join(root, "shared"), "dir")
	expect(() => call("secret")).toThrow()
	expect(readdirSync(outside)).toEqual([])
})

it("retains the original shared directory across outages and refuses replacement trees", () => {
	const secret = call("secret"),
		shared = join(root, "shared"),
		retained = join(root, "retained-shared")
	renameSync(shared, retained)
	expect(() => call("secret")).toThrow()
	expect(readdirSync(root)).toEqual(["retained-shared"])
	expect(call("ensureUserDir", { user: "healthy" })).toBe(join(root, "users", "healthy"))
	mkdirSync(shared)
	expect(() => call("secret")).toThrow("Runtime directory changed")
	expect(readdirSync(shared)).toEqual([])
	rmSync(shared, { recursive: true })
	renameSync(retained, shared)
	expect(call("secret")).toBe(secret)
})
it("never treats deletion of all known security files as a fresh installation", () => {
	call("secret")
	for (const name of readdirSync(join(root, "shared"))) rmSync(path(name))
	expect(() => call("secret")).toThrow("Security state unavailable")
	expect(readdirSync(join(root, "shared"))).toEqual([])
})
