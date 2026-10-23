import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, readFileSync, rmSync, writeFileSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { spawnSync } from "node:child_process"
import { composeSoul, coreSoul, SOUL_CORE, validateSoulDefinition, type SoulDefinition } from "@clara/shared"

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
	modules: { [SOUL_CORE]: "Shared core\r\n  ", "SOUL-OUTER.md": "Outer", "SOUL-INNER.md": "Inner" },
	compositions: {
		chat: [SOUL_CORE, "SOUL-OUTER.md"],
		subconscious: ["SOUL-INNER.md", SOUL_CORE],
		autonomy: [SOUL_CORE, "SOUL-INNER.md"],
	},
})

describe("modular SOUL", () => {
	it("rehearses the migration CLI: read-only dry run, exact migration, verification and idempotent repeat", async () => {
		const id = await import("./identity")
		const content = "Private wording\r\nthat must remain exact.  \n"
		id.writeIdentityRevision(id.identityDirectory("soul", "user-1"), { content, version: 4, updatedAt: 123 })
		id.saveIdentity("user", "USER stays unchanged", 0, "user-1")
		const run = (...args: string[]) => {
			const result = spawnSync(process.execPath, ["scripts/migrate-soul-modules.mjs", "--home", home, ...args], {
				encoding: "utf8",
				env: { ...process.env, CLARA_USER_ID: "user-1" },
			})
			expect(result.status, result.stderr).toBe(0)
			expect(result.stdout).not.toContain(content)
			return JSON.parse(result.stdout.trim()) as { status: string; version: number; sha256: string }
		}
		const dry = run("--dry-run")
		expect(dry.status).toBe("would-migrate")
		expect(id.nextIdentityVersion("soul", "user-1")).toBe(5)
		const migrated = run()
		expect(migrated).toMatchObject({ status: "migrated", version: 5, sha256: dry.sha256 })
		expect(run("--verify")).toMatchObject({ status: "verified", sha256: dry.sha256 })
		expect(run()).toMatchObject({ status: "already-modular", version: 5 })
		expect(id.getIdentity("user", "user-1")).toBe("USER stays unchanged")
	})
	it("migrates the exact current text once, keeps all history, and keeps shared identity ownership", async () => {
		const id = await import("./identity")
		const text = "\n---\n# Ελληνικά 😀\r\n\ntrailing spaces  \n{{SOUL}}\n"
		id.writeIdentityRevision(id.identityDirectory("soul", "user-1"), { content: "Earlier", version: 1, updatedAt: 1 })
		const old = { content: text, version: 2, updatedAt: 2 }
		id.writeIdentityRevision(id.identityDirectory("soul", "user-1"), old)
		const oldPath = join(id.identityDirectory("soul", "user-1"), "000002.md")
		const bytes = readFileSync(oldPath)
		expect(id.migrateSoulModules("clara")).toEqual({ status: "migrated", version: 3 })
		expect(readFileSync(oldPath)).toEqual(bytes)
		expect(readFileSync(join(id.identityDirectory("soul", "user-1"), "000003", SOUL_CORE), "utf8")).toBe(text)
		for (const mode of ["chat", "subconscious", "autonomy"] as const)
			expect(id.loadIdentity("clara", mode).soul).toBe(text)
		expect(id.readIdentityRevision(id.identityDirectory("soul", "user-1"), 2)).toEqual(old)
		expect(id.migrateSoulModules("user-1")).toEqual({ status: "already-modular", version: 3 })
		expect(id.listIdentityVersions("soul", "user-1")).toHaveLength(3)
		expect(id.loadIdentity("someone-else").soul).toBe("")
	})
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
		expect(id.readIdentity("soul")?.soulDefinition).toEqual(coreSoul("New CORE"))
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
