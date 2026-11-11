import { describe, it, expect, beforeEach, afterEach, vi } from "vitest"
import { mkdtempSync, readFileSync, readdirSync, writeFileSync, symlinkSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { spawn } from "node:child_process"

let TMP_HOME: string
vi.mock("node:os", async (importOriginal) => ({
	...(await importOriginal<typeof import("node:os")>()),
	homedir: () => TMP_HOME,
}))
beforeEach(() => {
	TMP_HOME = mkdtempSync(join(tmpdir(), "identity-test-"))
})
afterEach(() => {
	rmSync(TMP_HOME, { recursive: true, force: true })
})
async function fresh() {
	vi.resetModules()
	return import("./identity-test-support")
}

describe("file identities", () => {
	it("keeps profiles and private CORE edits independent within the main identity store", async () => {
		const { saveIdentity, loadIdentity } = await fresh()
		for (const id of ["user-1", "user-2"]) {
			await saveIdentity("soul", `${id} soul`, 0, id)
			await saveIdentity("user", `${id} user`, 0, id)
			expect(loadIdentity(id)).toEqual({ soul: `${id} soul`, user: `${id} user` })
		}
		expect(loadIdentity("clara")).toEqual({ soul: "user-1 soul", user: "" })
		await saveIdentity("soul", "generic edit", 1, "clara")
		expect(loadIdentity("user-1")).toEqual({ soul: "user-1 soul", user: "user-1 user" })
		expect(loadIdentity("clara", "subconscious").soul).toBe("generic edit")
		expect(loadIdentity("user-2").soul).toBe("user-2 soul")
		expect(loadIdentity("new-person")).toEqual({ soul: "", user: "" })
	})
	it("lets generic autonomy read its main-user SOUL files without exposing the main USER document", async () => {
		const { saveIdentity, identityDirectory, assertIdentityFileAccess } = await fresh()
		const { runWithUserContext } = await import("./users")
		await saveIdentity("soul", "Main soul", 0, "user-1")
		await saveIdentity("user", "Private user", 0, "user-1")
		runWithUserContext("clara", () => {
			expect(() =>
				assertIdentityFileAccess(join(identityDirectory("soul", "user-1"), "000001", "SOUL-CORE-SUBCONSCIOUS.md")),
			).not.toThrow()
			expect(() => assertIdentityFileAccess(join(identityDirectory("user", "user-1"), "000001.md"))).toThrow(
				"another profile",
			)
			expect(() => assertIdentityFileAccess(join(identityDirectory("soul", "user-1"), "000001.md"), true)).toThrow(
				"propose_identity_edit",
			)
		})
	})
	it("restricts model file reads to the caller's SOUL namespace, including symlink aliases", async () => {
		const { saveIdentity, identityDirectory, assertIdentityFileAccess } = await fresh()
		await saveIdentity("soul", "Same initial wording", 0, "user-1")
		const folder = join(identityDirectory("soul", "user-1"), "000001")
		const outer = join(folder, "SOUL-CORE.md"),
			inner = join(folder, "SOUL-CORE-SUBCONSCIOUS.md")
		expect(() => assertIdentityFileAccess(outer, false, "chat")).not.toThrow()
		expect(() => assertIdentityFileAccess(inner, false, "inner_thought")).not.toThrow()
		expect(() => assertIdentityFileAccess(outer, false, "inner_thought")).toThrow("read_identity")
		expect(() => assertIdentityFileAccess(inner, false, "chat")).toThrow("read_identity")
		expect(() => assertIdentityFileAccess(join(folder, "manifest.json"), false, "inner_autonomy")).toThrow(
			"read_identity",
		)
		const alias = join(TMP_HOME, "alias.md")
		symlinkSync(outer, alias)
		expect(() => assertIdentityFileAccess(alias, false, "inner_autonomy")).toThrow("read_identity")
		expect(() => assertIdentityFileAccess(alias, true, "chat")).toThrow("propose_identity_edit")
	})

	it("seeds missing SOULs once without replacing edited, cleared, or damaged history", async () => {
		const { seedSoul, getIdentity, saveIdentity, identityDirectory, listIdentityVersions } = await fresh()
		await seedSoul("new-person")
		const seed = getIdentity("soul", "new-person")
		expect(seed).toContain("# SOUL.md — Who I Am")
		expect(seed).toContain("### I Speak Sparingly")
		expect(seed).toContain('key "soul"')
		expect(seed).not.toContain("lives in the identity database")
		expect(getIdentity("user", "new-person")).toBe("")
		await seedSoul("new-person")
		expect(listIdentityVersions("soul", "new-person")).toHaveLength(1)
		await saveIdentity("soul", "My own identity", 1, "new-person")
		await seedSoul("new-person")
		expect(getIdentity("soul", "new-person")).toBe("My own identity")
		await saveIdentity("soul", "", 2, "new-person")
		await seedSoul("new-person")
		expect(getIdentity("soul", "new-person")).toBe("")
		const path = join(identityDirectory("soul", "new-person"), "000003", "SOUL-CORE.md")
		writeFileSync(path, "damaged")
		await seedSoul("new-person")
		expect(readFileSync(path, "utf8")).toBe("damaged")
	})
	it("preserves exact Markdown and timestamps, skips unchanged saves, and restores by appending", async () => {
		const { saveIdentity, readIdentity, listIdentityVersions, restoreIdentity } = await fresh()
		const text = "\n---\n# Ελληνικά 😀\r\n\ntrailing spaces  \n"
		const original = await saveIdentity("soul", text, 0)
		expect(await saveIdentity("soul", text, 0)).toEqual(original)
		await saveIdentity("soul", "changed", 1)
		expect((await restoreIdentity("soul", 1, 2)).version).toBe(3)
		expect(readIdentity("soul")?.content).toBe(text)
		expect(listIdentityVersions("soul").map((v) => v.version)).toEqual([3, 2, 1])
		expect(listIdentityVersions("soul")[2]).toEqual(original)
	})
	it("rejects a stale save and restore while preserving every existing revision", async () => {
		const { saveIdentity, restoreIdentity, readIdentity, identityDirectory } = await fresh()
		await saveIdentity("user", "original", 0)
		await saveIdentity("user", "newer", 1)
		const path = join(identityDirectory("user"), "000002.md"),
			bytes = readFileSync(path)
		await expect(saveIdentity("user", "stale", 1)).rejects.toThrow("changed since")
		await expect(restoreIdentity("user", 1, 1)).rejects.toThrow("changed since")
		expect(readFileSync(path)).toEqual(bytes)
		expect(readIdentity("user")?.content).toBe("newer")
	})
	it("ignores interrupted temporary writes and recovers the last readable revision without reusing damaged revision numbers", async () => {
		const { saveIdentity, getIdentity, identityDirectory, readIdentity, identitySnapshot } = await fresh()
		vi.spyOn(console, "warn").mockImplementation(() => undefined)
		await saveIdentity("soul", "good", 0)
		await saveIdentity("soul", "later", 1)
		const directory = identityDirectory("soul")
		writeFileSync(join(directory, "000002", "SOUL-CORE.md"), "incomplete")
		writeFileSync(join(directory, "000003.md.interrupted.tmp"), "partial")
		expect(getIdentity("soul")).toBe("good")
		const snapshot = identitySnapshot()
		expect(snapshot.versions.soul).toBe(1)
		expect(snapshot.nextVersions).toEqual({ soul: 3, user: 1 })
		const saved = await saveIdentity("soul", "repaired", snapshot.versions.soul)
		expect(saved.version).toBe(snapshot.nextVersions.soul)
		expect(identitySnapshot().nextVersions.soul).toBe(4)
		expect((await saveIdentity("soul", "second edit", saved.version)).version).toBe(4)
		expect(readFileSync(join(directory, "000002", "SOUL-CORE.md"), "utf8")).toBe("incomplete")
		expect(readIdentity("soul")?.content).toBe("second edit")
	})
	it("never treats damaged history as a new empty identity or breaks another profile", async () => {
		const { saveIdentity, getIdentity, identityDirectory, identitySnapshot } = await fresh()
		vi.spyOn(console, "warn").mockImplementation(() => undefined)
		await saveIdentity("soul", "user-1", 0, "user-1")
		await saveIdentity("soul", "user-2", 0, "user-2")
		writeFileSync(join(identityDirectory("soul", "user-1"), "000001", "SOUL-CORE.md"), "broken")
		await expect(saveIdentity("soul", "", 0, "user-1")).rejects.toThrow("no readable")
		expect(() => identitySnapshot("user-1")).toThrow("no readable")
		expect(getIdentity("soul", "user-1")).toBe("")
		expect(getIdentity("soul", "user-2")).toBe("user-2")
	})
	it("publishes at most one competing edit across independent processes", async () => {
		const { saveIdentity, readIdentity, identityDirectory } = await fresh()
		await saveIdentity("soul", "original", 0)
		const moduleUrl = new URL("./identity-engine.ts", import.meta.url).href
		const run = (content: string) =>
			new Promise<number | null>((resolve, reject) => {
				const code = `import {identityMutation} from ${JSON.stringify(moduleUrl)}; try { await identityMutation('save',{target:'soul',content:${JSON.stringify(content)},expected:1},'user-1') } catch(e) { if(e.status===409) process.exitCode=9; else throw e }`
				const child = spawn(process.execPath, ["--input-type=module", "-e", code], {
					env: { ...process.env, HOME: TMP_HOME, CLARA_USER_ID: "user-1" },
					stdio: ["ignore", "ignore", "pipe"],
				})
				let error = ""
				child.stderr.on("data", (chunk: Buffer) => {
					error += chunk.toString()
				})
				child.on("error", reject)
				child.on("close", (status) =>
					status === 0 || status === 9 ? resolve(status) : reject(new Error(error)),
				)
			})
		expect((await Promise.all([run("one"), run("two")])).sort()).toEqual([0, 9])
		expect(readIdentity("soul")?.version).toBe(2)
		expect(readdirSync(identityDirectory("soul")).filter((name) => /^\d{6,}$/.test(name))).toHaveLength(2)
	})
})
