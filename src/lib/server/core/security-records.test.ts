import {
	mkdtempSync,
	mkdirSync,
	readFileSync,
	writeFileSync,
	rmSync,
	readdirSync,
	statSync,
	symlinkSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { SecurityFiles, securityInitializedPath, parseAuthRecord, parseDeviceRegistry } from "./security-records"
import { buildPairedDevicesStore } from "../mobile/devices"
import { writeAtomicFile } from "../files/atomic.ts"

vi.mock("../files/atomic.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../files/atomic.ts")>()
	return { ...actual, writeAtomicFile: vi.fn(actual.writeAtomicFile) }
})
const actual = await vi.importActual<typeof import("../files/atomic.ts")>("../files/atomic.ts")
let root: string, files: SecurityFiles
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "clara-security-"))
	files = new SecurityFiles(root)
	vi.mocked(writeAtomicFile).mockImplementation(actual.writeAtomicFile)
})
afterEach(() => {
	vi.restoreAllMocks()
	rmSync(root, { recursive: true, force: true })
})
const json = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"))

describe("file authentication and paired-device state", () => {
	it("initializes both private records once and keeps the signing secret on restart", () => {
		const secret = files.readAuth().secret
		expect(secret).toHaveLength(43)
		expect(new SecurityFiles(root).readAuth().secret).toBe(secret)
		for (const name of ["auth", "paired-devices"] as const) {
			const path = files.path(name)
			expect(statSync(path).mode & 0o777).toBe(0o600)
		}
	})
	it("never reinitializes lost expected records or rotates credentials", () => {
		files.readAuth()
		for (const name of ["auth", "paired-devices"] as const) {
			rmSync(files.path(name))
		}
		expect(() => new SecurityFiles(root).readAuth()).toThrow("Security state unavailable")
		expect(statSync(securityInitializedPath(root)).mode & 0o777).toBe(0o600)
	})
	it("retains lockouts and revocations through restart in the canonical records", () => {
		const devices = buildPairedDevicesStore(files),
			id = devices.registerDevice("key", "Phone", "user-1")!
		files.updateAuth((record) => {
			record.attempts["user-1"] = { failures: 3, lockedUntil: 9000, updatedAt: 1000 }
		})
		devices.revokeDevice(id)
		const restarted = new SecurityFiles(root)
		expect(restarted.readAuth().attempts["user-1"].lockedUntil).toBe(9000)
		expect(buildPairedDevicesStore(restarted).findDeviceByPubkey("key")).toBeNull()
		expect(parseDeviceRegistry(json(files.path("paired-devices"))).devices[0].revoked).toBe(1)
	})
	it("keeps public device views credential-free and preserves ownership, metadata, IDs, and re-pairing", () => {
		const devices = buildPairedDevicesStore(files),
			a = devices.registerDevice("a", "A", "user-1")!,
			b = devices.registerDevice("b", "B", "user-2")!
		const oldToken = files.readDevices().devices[0].token
		devices.touchLastSeen("a")
		expect(devices.listDevices("user-1")).toHaveLength(1)
		expect(devices.getDevice(a)?.lastSeen).toBeTypeOf("number")
		expect(JSON.stringify(devices.listDevices())).not.toContain(oldToken)
		devices.revokeDeviceByPubkey("a")
		expect(devices.deviceSessionSecret(a)).not.toBe(oldToken)
		expect(devices.repairDevice("a", "Updated", "user-1")).toBe(true)
		expect(devices.getDevice(a)?.label).toBe("Updated")
		expect(devices.deviceSessionSecret(a)).not.toBe(oldToken)
		files.updateDevices((record) => {
			record.devices = record.devices.filter((device) => device.id !== b)
		})
		expect(devices.registerDevice("c", "C", "user-1")).toBeGreaterThan(b)
	})
	it("notices external primary edits, with no mutable references escaping", () => {
		files.readAuth()
		const path = files.path("auth"),
			record = parseAuthRecord(json(path))
		record.attempts["user-1"] = { failures: 3, lockedUntil: 9000, updatedAt: 1000 }
		writeFileSync(path, JSON.stringify(record))
		const read = files.readAuth()
		expect(read.attempts["user-1"].failures).toBe(3)
		read.attempts["user-1"].failures = 0
		expect(files.readAuth().attempts["user-1"].failures).toBe(3)
	})

	it("rejects damaged authentication state without rotating or copying it", () => {
		files.readAuth()
		writeFileSync(files.path("auth"), "{ damaged")
		expect(() => files.readAuth()).toThrow("Security state unavailable")
		expect(() => new SecurityFiles(root).readAuth()).toThrow("Security state unavailable")
		expect(readFileSync(files.path("auth"), "utf8")).toBe("{ damaged")
		expect(readdirSync(join(root, "shared")).sort()).toEqual([
			"auth.json",
			"paired-devices.json",
			"security.initialized",
		])
	})

	it("rejects unreadable device state while authentication remains readable", () => {
		const devices = buildPairedDevicesStore(files),
			id = devices.registerDevice("key", "Phone", "user-1")!
		devices.revokeDevice(id)
		writeFileSync(files.path("paired-devices"), "damaged")
		expect(() => buildPairedDevicesStore(new SecurityFiles(root)).findDeviceByPubkey("key")).toThrow(
			"Security state unavailable",
		)
		expect(files.readAuth().secret).toBeTruthy()
	})

	it("leaves state unchanged when a save fails before publication", () => {
		const devices = buildPairedDevicesStore(files),
			id = devices.registerDevice("key", "Phone", "user-1")!
		vi.mocked(writeAtomicFile).mockImplementationOnce(() => {
			throw new Error("disk full")
		})
		expect(() => devices.revokeDevice(id)).toThrow("Unable to save")
		expect(devices.findDeviceByPubkey("key")).not.toBeNull()
	})
	it("keeps published revocations consistent after a directory flush failure", () => {
		const devices = buildPairedDevicesStore(files),
			id = devices.registerDevice("key", "Phone", "user-1")!
		vi.spyOn(console, "warn").mockImplementation(() => undefined)
		vi.mocked(writeAtomicFile).mockImplementation((...args) => {
			actual.writeAtomicFile(...args)
			throw new Error("directory flush failed")
		})
		expect(devices.revokeDevice(id)).toBe(true)
		expect(devices.findDeviceByPubkey("key")).toBeNull()
		expect(buildPairedDevicesStore(new SecurityFiles(root)).findDeviceByPubkey("key")).toBeNull()
	})

	it("rejects symlink records without modifying targets", () => {
		files.readAuth()
		rmSync(files.path("auth"))
		const target = join(root, "outside")
		writeFileSync(target, "untouched")
		symlinkSync(target, files.path("auth"))
		expect(() => new SecurityFiles(root).readAuth()).toThrow()
		expect(readFileSync(target, "utf8")).toBe("untouched")
	})
})
it("refuses missing device state after publication rather than restoring access", () => {
	const devices = buildPairedDevicesStore(files),
		id = devices.registerDevice("key", "Phone", "user-1")!
	devices.revokeDevice(id)
	rmSync(files.path("paired-devices"))
	expect(() => devices.findDeviceByPubkey("key")).toThrow("Security state unavailable")
	expect(() => buildPairedDevicesStore(new SecurityFiles(root)).findDeviceByPubkey("key")).toThrow(
		"Security state unavailable",
	)
})

it("retries a failed initialization guard without replacing the published secret", () => {
	vi.mocked(writeAtomicFile).mockImplementation((path, text, exclusive, published) => {
		if (path === securityInitializedPath(root)) throw new Error("guard unavailable")
		actual.writeAtomicFile(path, text, exclusive, published)
	})
	expect(() => files.readAuth()).toThrow("guard unavailable")
	const secret = parseAuthRecord(json(files.path("auth"))).secret
	vi.mocked(writeAtomicFile).mockImplementation(actual.writeAtomicFile)
	expect(files.readAuth().secret).toBe(secret)
	expect(new SecurityFiles(root).readAuth().secret).toBe(secret)
	expect(statSync(securityInitializedPath(root)).mode & 0o777).toBe(0o600)
})
it("never generates replacement credentials from an invalid existing secret", () => {
	files.readAuth()
	const record = parseAuthRecord(json(files.path("auth")))
	writeFileSync(files.path("auth"), JSON.stringify({ ...record, secret: null }))
	expect(() => files.readAuth()).toThrow("Security state unavailable")
	expect(() => new SecurityFiles(root).readAuth()).toThrow("Security state unavailable")
})

it("does not change files through a symlinked parent while updating records", () => {
	files.readAuth()
	const text = readFileSync(files.path("auth"), "utf8")
	const directory = join(root, "external")
	mkdirSync(directory)
	const target = join(directory, "auth.json")
	writeFileSync(target, text, { mode: 0o644 })
	rmSync(join(root, "shared"), { recursive: true })
	symlinkSync(directory, join(root, "shared"), "dir")
	vi.spyOn(console, "warn").mockImplementation(() => undefined)
	expect(() =>
		files.updateAuth((record) => {
			record.attempts = {}
		}),
	).toThrow()
	expect(statSync(target).mode & 0o777).toBe(0o644)
	expect(readdirSync(directory)).toEqual(["auth.json"])
	expect(readFileSync(target, "utf8")).toBe(text)
})
