import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { existsSync } from "node:fs"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

let dir: string

beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), "clara-edge-test-"))
	vi.resetModules()
	vi.doMock("$lib/server/core/paths", () => ({
		CLARA_DIR: dir,
		SHARED_DIR: join(dir, "shared"),
		USERS_DIR: join(dir, "users"),
		CLARA_SCOPE_ID: "clara",
		GLOBAL_TASK_USER_ID: "clara",
		SHARED_MEMORY_USER_ID: "clara",
	}))
})

afterAll(() => {
	rmSync(dir, { recursive: true, force: true })
})

describe("paired devices store", () => {
	it("registers, finds, repairs, and revokes devices", async () => {
		const { createAppDb } = await import("$lib/server/core/app-db/index")
		const app = createAppDb(join(dir, "devices-app.sqlite"))

		const id = app.registerDevice("pub-1", "phone", "user-1")
		expect(id).toBeTypeOf("number")
		const deviceId = id!

		// Duplicate live pubkey is rejected.
		expect(app.registerDevice("pub-1", "other", "user-1")).toBeNull()

		const found = app.findDeviceByPubkey("pub-1")
		expect(found?.user).toBe("user-1")
		expect(found?.revoked).toBe(false)
		expect(found?.label).toBe("phone")

		// Token lookup (bridge auth path).
		const row = app.db.prepare(`SELECT token FROM paired_devices WHERE pubkey = ?`).get("pub-1") as {
			token: string
		}
		expect(app.findDeviceByToken(row.token)?.pubkey).toBe("pub-1")

		// Revoke: find returns null (live-only), list still shows it as revoked.
		expect(app.revokeDevice(deviceId)).toBe(true)
		expect(app.findDeviceByPubkey("pub-1")).toBeNull()
		expect(app.findDeviceByToken(row.token)).toBeNull()
		const list = app.listDevices()
		expect(list).toHaveLength(1)
		expect(list[0].revoked).toBe(true)

		// Re-pairing (repair) re-activates with a fresh token.
		expect(app.repairDevice("pub-1", "phone-2", "user-1")).toBe(true)
		const repaired = app.findDeviceByPubkey("pub-1")
		expect(repaired?.label).toBe("phone-2")
		expect(repaired?.revoked).toBe(false)
		const newTokenRow = app.db.prepare(`SELECT token FROM paired_devices WHERE pubkey = ?`).get("pub-1") as {
			token: string
		}
		expect(newTokenRow.token).not.toBe(row.token)

		// Revoke-all.
		app.registerDevice("pub-2", "tablet", "user-1")
		expect(app.revokeAllDevices()).toBe(2)
		expect(app.listDevices().every((d) => d.revoked)).toBe(true)
	})

	it("scopes listing by user", async () => {
		const { createAppDb } = await import("$lib/server/core/app-db/index")
		const app = createAppDb(join(dir, "devices-scoped.sqlite"))
		app.registerDevice("pub-a", "a", "user-1")
		app.registerDevice("pub-b", "b", "user-2")
		expect(app.listDevices()).toHaveLength(2)
		expect(app.listDevices("user-1")).toHaveLength(1)
		expect(app.listDevices("user-1")[0].pubkey).toBe("pub-a")
	})
})

describe("box identity", () => {
	it("creates the Ed25519 identity once and keeps it stable (QR carries the pubkey)", async () => {
		const { getBoxIdentity, pipeQrPayload } = await import("$lib/server/edge/identity")
		const first = getBoxIdentity()
		expect(existsSync(first.keyPath)).toBe(true)
		expect(existsSync(first.certPath)).toBe(true)
		expect(first.publicKeyBase64).toBeTypeOf("string")
		expect(first.publicKeyBase64.length).toBeGreaterThan(40)

		// Second call: same identity (never regenerated).
		const second = getBoxIdentity()
		expect(second.publicKeyBase64).toBe(first.publicKeyBase64)

		// The cert carries the identity pubkey (what the phone pins).
		const { X509Certificate } = await import("node:crypto")
		const { readFileSync } = await import("node:fs")
		const cert = new X509Certificate(readFileSync(first.certPath, "utf8"))
		const spki = cert.publicKey.export({ type: "spki", format: "der" }) as Buffer
		expect(spki.subarray(spki.length - 32).toString("base64")).toBe(first.publicKeyBase64)

		// QR payload: identity + port, parseable.
		const payload = pipeQrPayload(4100)
		expect(payload.startsWith("clara-pipe://v1?pk=")).toBe(true)
		expect(payload).toContain(`pk=${first.publicKeyBase64}`)
		expect(payload).toContain("port=4100")
	})
})
