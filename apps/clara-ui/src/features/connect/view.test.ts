import { expect, it } from "vitest"
import type { MobileDevice } from "../../browser/index.js"
import { pendingRevocationIds, unrevokedDevices } from "./view.js"

it("recovers equivalent saved device IDs without accepting an ambiguous partial target list", () => {
	expect(pendingRevocationIds([3, "3", " 4 ", 5])).toEqual([3, 4, 5])
	expect(pendingRevocationIds([])).toEqual([])
	for (const value of [null, {}, [3, "broken"], [null], [true], [0], [-1], [1.5], [Infinity]])
		expect(() => pendingRevocationIds(value)).toThrow()
})

it("retries only original targets still active in an authoritative device snapshot", () => {
	const devices: MobileDevice[] = [
		{ id: 3, label: "Active", user: "user-1", pubkey: "fixture", createdAt: 1, lastSeen: null, revoked: false },
		{ id: 4, label: "Revoked", user: "user-1", pubkey: "fixture", createdAt: 1, lastSeen: null, revoked: true },
		{ id: 6, label: "Newly paired", user: "user-1", pubkey: "fixture", createdAt: 1, lastSeen: null, revoked: false },
	]
	expect(unrevokedDevices([3, 4, 5], devices)).toEqual([3])
	expect(unrevokedDevices([4, 5], devices)).toEqual([])
	expect(unrevokedDevices([3], [])).toEqual([])
})
