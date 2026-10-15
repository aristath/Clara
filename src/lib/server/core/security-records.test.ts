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
import { buildPairedDevicesStore } from "../edge/devices"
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
			expect(json(path)).toEqual(json(path + ".bak"))
			expect(statSync(path).mode & 0o777).toBe(0o600)
			expect(statSync(path + ".bak").mode & 0o777).toBe(0o600)
		}
	})
	it("never reinitializes lost expected records or rotates credentials", () => {
		files.readAuth()
		for (const name of ["auth", "paired-devices"] as const) {
			rmSync(files.path(name))
			rmSync(files.path(name) + ".bak")
		}
		expect(() => new SecurityFiles(root).readAuth()).toThrow("Security state unavailable")
		expect(statSync(securityInitializedPath(root)).mode & 0o777).toBe(0o600)
	})
	it("retains lockouts and revocations through restart, with a CURRENT recovery copy", () => {
		const devices = buildPairedDevicesStore(files),
			id = devices.registerDevice("key", "Phone", "user-1")!
		files.updateAuth((record) => {
			record.attempts["user-1"] = { failures: 3, lockedUntil: 9000, updatedAt: 1000 }
		})
		devices.revokeDevice(id)
		const restarted = new SecurityFiles(root)
		expect(restarted.readAuth().attempts["user-1"].lockedUntil).toBe(9000)
		expect(buildPairedDevicesStore(restarted).findDeviceByPubkey("key")).toBeNull()
		expect(parseDeviceRegistry(json(files.path("paired-devices") + ".bak")).devices[0].revoked).toBe(1)
	})
	it("keeps public device views credential-free and preserves ownership, metadata, IDs, and re-pairing", () => {
		const devices = buildPairedDevicesStore(files),
			a = devices.registerDevice("a", "A", "user-1")!,
			b = devices.registerDevice("b", "B", "user-2")!
		const oldToken = files.readDevices().devices[0].token
		devices.setLastEndpoint("a", "192.0.2.1")
		devices.touchLastSeen("a")
		expect(devices.listDevices("user-1")).toHaveLength(1)
		expect(devices.getDevice(a)?.lastEndpoint).toBe("192.0.2.1")
		expect(devices.getDevice(a)?.lastSeen).toBeTypeOf("number")
		expect(JSON.stringify(devices.listDevices())).not.toContain(oldToken)
		devices.revokeDeviceByPubkey("a")
		expect(devices.findDeviceByToken(oldToken)).toBeNull()
		expect(devices.repairDevice("a", "Updated", "user-1")).toBe(true)
		expect(devices.getDevice(a)?.label).toBe("Updated")
		expect(devices.findDeviceByToken(oldToken)).toBeNull()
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
	it("does not undo a published update when the recovery copy is newer than primary", () => {
		files.readAuth()
		const before = readFileSync(files.path("auth"), "utf8")
		files.updateAuth((record) => {
			record.attempts["user-1"] = { failures: 3, lockedUntil: 9000, updatedAt: 1000 }
		})
		writeFileSync(files.path("auth"), before)
		expect(new SecurityFiles(root).readAuth().attempts["user-1"].failures).toBe(3)
	})
	it("preserves damaged files and repairs from the latest process state on an explicit update", () => {
		const secret = files.readAuth().secret
		writeFileSync(files.path("auth"), "{ damaged")
		const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined)
		expect(files.readAuth().secret).toBe(secret)
		files.updateAuth((record) => {
			record.attempts["user-1"] = { failures: 1, lockedUntil: null, updatedAt: 1000 }
		})
		const retained = readdirSync(join(root, "shared")).find((name) => name.endsWith(".damaged"))!
		expect(readFileSync(join(root, "shared", retained), "utf8")).toBe("{ damaged")
		expect(new SecurityFiles(root).readAuth().secret).toBe(secret)
		warning.mockRestore()
	})
	it("rejects cold recovery from an ambiguous backup instead of restoring revoked access", () => {
		const devices = buildPairedDevicesStore(files),
			id = devices.registerDevice("key", "Phone", "user-1")!
		const before = readFileSync(files.path("paired-devices"), "utf8")
		devices.revokeDevice(id)
		writeFileSync(files.path("paired-devices") + ".bak", before)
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
	it.each(["backup", "primary"])(
		"keeps post-publication %s failures consistent and finishes revocation cleanup",
		(stage) => {
			const devices = buildPairedDevicesStore(files),
				id = devices.registerDevice("key", "Phone", "user-1")!
			vi.spyOn(console, "warn").mockImplementation(() => undefined)
			vi.mocked(writeAtomicFile).mockImplementation((path, text, exclusive, published) => {
				actual.writeAtomicFile(path, text, exclusive, published)
				if (stage === "backup" ? path.endsWith(".bak") : !path.endsWith(".bak"))
					throw new Error("directory flush failed")
			})
			expect(devices.revokeDevice(id)).toBe(true)
			expect(devices.findDeviceByPubkey("key")).toBeNull()
			expect(buildPairedDevicesStore(new SecurityFiles(root)).findDeviceByPubkey("key")).toBeNull()
		},
	)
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

it("retains a published revocation if the new recovery copy becomes unavailable", () => {
	const devices = buildPairedDevicesStore(files),
		id = devices.registerDevice("key", "Phone", "user-1")!
	vi.spyOn(console, "warn").mockImplementation(() => undefined)
	vi.mocked(writeAtomicFile).mockImplementation((path, text, exclusive, published) => {
		if (!path.endsWith(".bak")) throw new Error("primary unavailable")
		actual.writeAtomicFile(path, text, exclusive, published)
	})
	devices.revokeDevice(id)
	rmSync(files.path("paired-devices") + ".bak")
	expect(devices.findDeviceByPubkey("key")).toBeNull()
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

it("never treats a missing existing secret as an uninitialized credential", () => {
	const secret = files.readAuth().secret
	const record = parseAuthRecord(json(files.path("auth")))
	writeFileSync(files.path("auth"), JSON.stringify({ ...record, secret: null }))
	vi.spyOn(console, "warn").mockImplementation(() => undefined)
	expect(files.readAuth().secret).toBe(secret)
	expect(() => new SecurityFiles(root).readAuth()).toThrow("Security state unavailable")
})
it("does not change files through a symlinked parent while preserving damage", () => {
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
