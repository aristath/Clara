import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, readFileSync, rmSync, writeFileSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { composeSoul, coreSoul, validateSoulDefinition, SOUL_CORE, type SoulDefinition } from "@clara/shared"

let home: string
vi.mock("node:os", async (original) => ({ ...(await original<typeof import("node:os")>()), homedir: () => home }))
beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "soul-modules-"))
	vi.resetModules()
})
afterEach(() => {
	rmSync(home, { recursive: true, force: true })
})
const definition = (): SoulDefinition => ({
	modules: {
		[SOUL_CORE]: "Shared core\r\n  ",
		"SOUL-OUTER.md": "Outer",
		"SOUL-INNER.md": "Inner",
		"SOUL-CORE-SUBCONSCIOUS.md": "Shared core\r\n  ",
		"SOUL-OUTER-SUBCONSCIOUS.md": "Outer",
		"SOUL-INNER-SUBCONSCIOUS.md": "Inner",
	},
	compositions: {
		chat: [SOUL_CORE, "SOUL-OUTER.md"],
		subconscious: ["SOUL-INNER-SUBCONSCIOUS.md", "SOUL-CORE-SUBCONSCIOUS.md"],
		autonomy: ["SOUL-CORE-SUBCONSCIOUS.md", "SOUL-INNER-SUBCONSCIOUS.md"],
	},
})

describe("modular SOUL", () => {
	it("saves coordinated module changes, composes each mode in order and restores the whole definition", async () => {
		const id = await import("./identity")
		const first = id.saveSoulDefinition(definition(), 0)
		expect(id.loadIdentity(undefined, "chat").soul).toBe("Shared core\r\n  \n\nOuter")
		expect(id.loadIdentity("clara", "subconscious").soul).toBe("Inner\n\nShared core\r\n  ")
		expect(id.loadIdentity("clara", "autonomy").soul).toBe("Shared core\r\n  \n\nInner")
		const next = definition()
		delete next.modules["SOUL-OUTER.md"]
		next.compositions.chat = [SOUL_CORE]
		id.saveSoulDefinition(next, first.version)
		const restored = id.restoreIdentity("soul", 1, 2)
		expect(restored.version).toBe(3)
		expect(restored.soulDefinition).toEqual(validateSoulDefinition(definition()))
		expect(id.identitySnapshot().soulDefinition).toEqual(restored.soulDefinition)
	})
	it("rejects stale saves and monolithic overwrites without flattening modules, but supports a CORE-only edit", async () => {
		const id = await import("./identity")
		id.saveSoulDefinition(coreSoul("Original"), 0)
		id.saveIdentity("soul", "New CORE", 1)
		expect(id.readIdentity("soul")?.soulDefinition).toEqual(
			validateSoulDefinition({
				...coreSoul("New CORE"),
				modules: { "SOUL-CORE.md": "New CORE", "SOUL-CORE-SUBCONSCIOUS.md": "Original" },
				compositions: {
					chat: ["SOUL-CORE.md"],
					subconscious: ["SOUL-CORE-SUBCONSCIOUS.md"],
					autonomy: ["SOUL-CORE-SUBCONSCIOUS.md"],
				},
			}),
		)
		id.saveSoulDefinition(definition(), 2)
		expect(() => id.saveSoulDefinition(coreSoul("Stale"), 1)).toThrow("changed since")
		expect(() => id.saveIdentity("soul", "Flattened", 3)).toThrow("multiple modules")
		expect(id.loadIdentity().soul).toBe(composeSoul(definition()))
		expect(id.nextIdentityVersion("soul")).toBe(4)
	})
	it("recovers a complete predecessor if a module is damaged without mixing revisions or reusing its number", async () => {
		const id = await import("./identity")
		vi.spyOn(console, "warn").mockImplementation(() => undefined)
		id.saveSoulDefinition(coreSoul("First"), 0)
		id.saveSoulDefinition(definition(), 1)
		writeFileSync(join(id.identityDirectory("soul"), "000002", "SOUL-INNER.md"), "damaged")
		expect(id.loadIdentity(undefined, "subconscious").soul).toBe("First")
		expect(id.nextIdentityVersion("soul")).toBe(3)
		expect(id.saveSoulDefinition(coreSoul("Repair"), 1).version).toBe(3)
		expect(readFileSync(join(id.identityDirectory("soul"), "000002", "SOUL-INNER.md"), "utf8")).toBe("damaged")
	})
	it("rejects linked modules and traversal in stored manifests", async () => {
		const id = await import("./identity")
		id.saveSoulDefinition(coreSoul("Original"), 0)
		const folder = join(id.identityDirectory("soul"), "000001")
		rmSync(join(folder, SOUL_CORE))
		symlinkSync(join(folder, "manifest.json"), join(folder, SOUL_CORE))
		expect(() => id.readIdentityRevision(id.identityDirectory("soul"), 1)).toThrow("regular files")
		writeFileSync(
			join(folder, "manifest.json"),
			JSON.stringify({
				version: 1,
				updatedAt: 1,
				modules: { "../outside.md": { sha256: "anything" } },
				compositions: {},
			}),
		)
		expect(() => id.readIdentityRevision(id.identityDirectory("soul"), 1)).toThrow("Invalid module name")
	})
	it.each([
		{ ...definition(), modules: { "SOUL-OTHER.md": "no core" } },
		{ ...definition(), modules: { ...definition().modules, "../SOUL-EVIL.md": "outside" } },
		{ ...definition(), compositions: { ...definition().compositions, chat: [SOUL_CORE, SOUL_CORE] } },
		{ ...definition(), compositions: { ...definition().compositions, chat: [SOUL_CORE, "SOUL-MISSING.md"] } },
		{ ...definition(), compositions: { ...definition().compositions, subconscious: [] } },
		{ ...definition(), compositions: { ...definition().compositions, other: [SOUL_CORE] } },
	])("rejects an invalid definition before publishing", async (value) => {
		const id = await import("./identity")
		id.saveSoulDefinition(coreSoul("Original"), 0)
		expect(() => id.saveSoulDefinition(value, 1)).toThrow()
		expect(id.nextIdentityVersion("soul")).toBe(2)
		expect(id.loadIdentity().soul).toBe("Original")
	})
})
