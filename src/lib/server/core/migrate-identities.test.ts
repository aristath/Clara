import Database from "better-sqlite3"
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

let home: string
vi.mock("node:os", async (importOriginal) => ({
	...(await importOriginal<typeof import("node:os")>()),
	homedir: () => home,
}))
beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "identity-migration-"))
})
afterEach(() => {
	rmSync(home, { recursive: true, force: true })
})
async function fixture() {
	vi.resetModules()
	const root = join(home, ".clara")
	mkdirSync(join(root, "shared"), { recursive: true })
	writeFileSync(
		join(root, "shared", "users.json"),
		JSON.stringify({ users: [{ id: "user-1" }, { id: "user-2" }, { id: "_profile" }] }),
	)
	const source = join(root, "app.sqlite"),
		db = new Database(source)
	db.exec("CREATE TABLE identity (key TEXT,version INTEGER,content TEXT,updated_at INTEGER,PRIMARY KEY(key,version))")
	const insert = db.prepare("INSERT INTO identity VALUES(?,?,?,?)")
	insert.run("clara", 1, "\n# Shared Ελληνικά 😀\r\n", 10)
	insert.run("clara", 4, "\n# Shared Ελληνικά 😀\r\n", 20)
	insert.run("user-1", 7, "John details  \n", 30)
	db.close()
	return { root, source, ...(await import("./migrate-identities")), ...(await import("./identity")) }
}

describe("identity migration", () => {
	it("dry runs without creating destinations or modifying the source", async () => {
		const { root, source, migrateIdentities } = await fixture()
		const original = readFileSync(source)
		expect(migrateIdentities(root, { dryRun: true })).toHaveLength(4)
		expect(readdirSync(root).sort()).toEqual(["app.sqlite", "shared"])
		expect(readFileSync(source)).toEqual(original)
	})
	it("preserves all versions and exact content, forks each user, and shares the main user's SOUL with autonomy", async () => {
		const { root, source, migrateIdentities, readIdentityRevision, identityDirectory, saveIdentity, loadIdentity } =
			await fixture()
		const original = readFileSync(source)
		expect(migrateIdentities(root).every((item) => item.status === "migrated")).toBe(true)
		for (const id of ["user-1", "user-2", "clara", "_profile"]) {
			const directory = identityDirectory("soul", id)
			expect(readIdentityRevision(directory, 1)).toEqual({
				version: 1,
				content: "\n# Shared Ελληνικά 😀\r\n",
				updatedAt: 10,
			})
			expect(readIdentityRevision(directory, 4)).toEqual({
				version: 4,
				content: "\n# Shared Ελληνικά 😀\r\n",
				updatedAt: 20,
			})
		}
		expect(loadIdentity("user-1").user).toBe("John details  \n")
		expect(loadIdentity("clara").user).toBe("")
		saveIdentity("soul", "John only", 4, "user-1")
		expect(migrateIdentities(root).every((item) => item.status === "preserved-existing")).toBe(true)
		expect(migrateIdentities(root, { verify: true }).every((item) => item.status === "verified")).toBe(true)
		expect(loadIdentity("user-1").soul).toBe("John only")
		expect(loadIdentity("clara").soul).toBe("John only")
		expect(loadIdentity("user-2").soul).toContain("Shared")
		expect(readFileSync(source)).toEqual(original)
	})
	it("does not overwrite an existing modified revision, including during verification", async () => {
		const { root, migrateIdentities, identityDirectory } = await fixture()
		migrateIdentities(root)
		const path = join(identityDirectory("user", "user-1"), "000007.md")
		writeFileSync(path, "edited outside the application")
		migrateIdentities(root)
		expect(() => migrateIdentities(root, { verify: true })).toThrow()
		expect(readFileSync(path, "utf8")).toBe("edited outside the application")
	})
	it.each([false, true])(
		"recovers an unfinished destination without losing temporary files (temporary file: %s)",
		async (withTemporary) => {
			const { root, source, migrateIdentities, identityDirectory, readIdentityRevision } = await fixture()
			const directory = identityDirectory("soul", "user-1")
			mkdirSync(directory, { recursive: true })
			const name = "000001.md.00000000-0000-4000-8000-000000000000.tmp"
			if (withTemporary) writeFileSync(join(directory, name), "interrupted private write")
			const original = readFileSync(source)
			expect(
				migrateIdentities(root, { dryRun: true }).find((row) => row.user === "user-1" && row.target === "soul")
					?.status,
			).toBe("would-migrate")
			expect(readdirSync(directory)).toEqual(withTemporary ? [name] : [])
			expect(migrateIdentities(root).find((row) => row.user === "user-1" && row.target === "soul")?.status).toBe(
				"migrated",
			)
			expect(readIdentityRevision(directory, 4).content).toBe("\n# Shared Ελληνικά 😀\r\n")
			const archive = readdirSync(dirname(directory)).find(
				(entry) => entry.startsWith("soul.") && entry.endsWith(".interrupted"),
			)!
			if (withTemporary)
				expect(readFileSync(join(dirname(directory), archive, name), "utf8")).toBe("interrupted private write")
			expect(migrateIdentities(root, { verify: true }).every((row) => row.status === "verified")).toBe(true)
			expect(migrateIdentities(root).every((row) => row.status === "preserved-existing")).toBe(true)
			expect(readFileSync(source)).toEqual(original)
		},
	)
	it("preserves a destination containing unrecognized files instead of treating it as an interrupted write", async () => {
		const { root, migrateIdentities, identityDirectory } = await fixture()
		const directory = identityDirectory("soul", "user-1")
		mkdirSync(directory, { recursive: true })
		writeFileSync(join(directory, "notes.md"), "keep this file")
		expect(migrateIdentities(root).find((row) => row.user === "user-1" && row.target === "soul")?.status).toBe(
			"preserved-existing",
		)
		expect(readdirSync(directory)).toEqual(["notes.md"])
		expect(readFileSync(join(directory, "notes.md"), "utf8")).toBe("keep this file")
	})
})
