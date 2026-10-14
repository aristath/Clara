import { describe, expect, it } from "vitest"
import { dispatchPipeWrite } from "./bridge"
import { getIdentity, saveIdentity, listIdentityVersions } from "../core/identity"

describe("phone identity compatibility", () => {
	it("accepts older phone edits and restores, preserves history, and replays acknowledgements once", async () => {
		const userId = "legacy-phone"
		saveIdentity("soul", "Original soul", 0, userId)
		saveIdentity("user", "Original user", 0, userId)
		const edit = await dispatchPipeWrite(
			userId,
			"identity.update",
			{ soul: "Phone soul", user: "Original user" },
			"legacy-identity-edit-0001",
		)
		expect(edit).toMatchObject({ ok: true, ref: { versions: { soul: 2, user: 1 } } })
		expect(getIdentity("soul", userId)).toBe("Phone soul")
		expect(getIdentity("user", userId)).toBe("Original user")
		const restore = await dispatchPipeWrite(
			userId,
			"identity.restore",
			{ target: "soul", version: 1 },
			"legacy-identity-restore-01",
		)
		expect(restore.ok).toBe(true)
		expect(getIdentity("soul", userId)).toBe("Original soul")
		await dispatchPipeWrite(
			userId,
			"identity.restore",
			{ target: "soul", version: 1 },
			"legacy-identity-restore-01",
		)
		expect(listIdentityVersions("soul", userId).map((row) => row.version)).toEqual([3, 2, 1])
	})
	it("keeps stale checks for versioned phone writes and never converts malformed preconditions to legacy writes", async () => {
		const userId = "versioned-phone"
		saveIdentity("soul", "Original", 0, userId)
		saveIdentity("soul", "Newer", 1, userId)
		const edit = await dispatchPipeWrite(
			userId,
			"identity.update",
			{ soul: "Stale", expectedVersions: { soul: 1 } },
			"versioned-identity-edit-01",
		)
		expect(edit.ok).toBe(false)
		const restore = await dispatchPipeWrite(
			userId,
			"identity.restore",
			{ target: "soul", version: 1, expectedVersion: 1 },
			"versioned-identity-restore-01",
		)
		expect(restore.ok).toBe(false)
		const malformed = await dispatchPipeWrite(
			userId,
			"identity.update",
			{ soul: "Bad", user: "Bad", expectedVersions: null },
			"invalid-identity-edit-0001",
		)
		expect(malformed.ok).toBe(false)
		expect(getIdentity("soul", userId)).toBe("Newer")
	})
})
