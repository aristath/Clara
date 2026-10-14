import Database from "better-sqlite3"
import { execFileSync } from "node:child_process"
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, it } from "vitest"
import { legacyMediaRecord, migrateMediaMetadata } from "./migrate-media-metadata"
import { MediaCatalog } from "../chat/media-records"

let root: string
const row = {
	id: "stable-id",
	storage_key: "stable-id.png",
	filename: "Clara.png",
	mime_type: "image/png",
	size_bytes: 0,
	sha256: "legacy-hash",
	width: null,
	height: null,
	source: "unknown-legacy-source",
	created_at: 123,
	description: "Winking",
	people: '["Clara"]',
	tags: '["identity-seed","wink"]',
	provenance: JSON.stringify({
		tool: "edit_image",
		prompt: "Original prompt",
		future: false,
		parameters: { seed: 0, custom: [null, ""] },
	}),
	legacy_extra: "preserve this too",
}
function source(user: string, legacy = false) {
	const dir = join(root, "users", user)
	mkdirSync(dir, { recursive: true })
	const path = join(dir, ".state.sqlite")
	const db = new Database(path)
	const fields = legacy ? Object.keys(row).slice(0, 10) : Object.keys(row)
	db.exec(
		`CREATE TABLE assets (${fields.map((field) => `${field} ${["size_bytes", "width", "height", "created_at"].includes(field) ? "INTEGER" : "TEXT"}`).join(",")})`,
	)
	db.prepare(`INSERT INTO assets VALUES (${fields.map(() => "?").join(",")})`).run(
		...fields.map((field) => row[field as keyof typeof row]),
	)
	db.close()
	return path
}
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "media-migration-"))
})
afterEach(() => {
	rmSync(root, { recursive: true, force: true })
})

it("dry-runs without writes, preserves complete per-user records and missing bytes, and verifies every value", () => {
	const paths = [source("alice"), source("bob")]
	const before = paths.map((path) => readFileSync(path))
	expect(migrateMediaMetadata(root, { dryRun: true }).map((item) => item.migrated)).toEqual([1, 1])
	expect(readdirSync(join(root, "users/alice"))).toEqual([".state.sqlite"])
	expect(migrateMediaMetadata(root).map((item) => item.status)).toEqual(["migrated", "migrated"])
	expect(migrateMediaMetadata(root, { verify: true }).map((item) => item.records)).toEqual([1, 1])
	for (let i = 0; i < paths.length; i++) expect(readFileSync(paths[i])).toEqual(before[i])
	const catalog = new MediaCatalog(join(root, "users/alice/assets"))
	expect(catalog.get(row.id)).toEqual(legacyMediaRecord(row))
	expect(catalog.get(row.id)?.legacy_extra).toBe("preserve this too")
	catalog.close()
	const path = join(root, "users/alice/assets/stable-id.meta.json")
	writeFileSync(path, JSON.stringify({ ...legacyMediaRecord(row), description: "Different" }))
	expect(() => migrateMediaMetadata(root, { verify: true })).toThrow("mismatch")
})

it("does not overwrite newer metadata or resurrect assets deleted after a completed migration", () => {
	source("alice")
	source("bob")
	migrateMediaMetadata(root)
	const alice = new MediaCatalog(join(root, "users/alice/assets"))
	const bob = new MediaCatalog(join(root, "users/bob/assets"))
	alice.update(row.id, { filename: "New name.png", tags: ["new"] })
	bob.delete(row.id)
	expect(migrateMediaMetadata(root).map((item) => item.status)).toEqual(["already-migrated", "already-migrated"])
	expect(alice.get(row.id)?.filename).toBe("New name.png")
	expect(bob.get(row.id)).toBeNull()
	expect(readdirSync(bob.directory)).toEqual([])
	alice.close()
	bob.close()
})

it("supports old schemas without inventing generation provenance", () => {
	source("alice", true)
	migrateMediaMetadata(root)
	migrateMediaMetadata(root, { verify: true })
	const catalog = new MediaCatalog(join(root, "users/alice/assets"))
	expect(catalog.get(row.id)).toMatchObject({ description: "", people: [], tags: [], provenance: null })
	catalog.close()
})

it("resumes a partially written migration and restores its missing initial backup", () => {
	source("alice")
	const directory = join(root, "users/alice/assets")
	mkdirSync(directory)
	writeFileSync(join(directory, "stable-id.meta.json"), JSON.stringify(legacyMediaRecord(row)), { mode: 0o600 })
	expect(migrateMediaMetadata(root)[0]).toMatchObject({ preserved: 1, status: "migrated" })
	expect(migrateMediaMetadata(root, { verify: true })[0].status).toBe("verified")
})

it("preserves conflicting pre-existing files and requires review before marking cutover complete", () => {
	source("alice")
	const catalog = new MediaCatalog(join(root, "users/alice/assets"))
	catalog.create({ ...legacyMediaRecord(row), description: "Newer metadata" })
	expect(() => migrateMediaMetadata(root)).toThrow("preserved without overwrite")
	expect(catalog.get(row.id)?.description).toBe("Newer metadata")
	expect(readdirSync(join(root, "users/alice"))).not.toContain(".media-migration-complete.json")
	catalog.close()
})

it("rejects unsafe legacy IDs and storage paths before writing sidecars", () => {
	const path = source("alice")
	const db = new Database(path)
	db.prepare("UPDATE assets SET storage_key='../private.png'").run()
	db.close()
	expect(() => migrateMediaMetadata(root)).toThrow("Invalid media metadata")
	expect(readdirSync(join(root, "users/alice"))).toEqual([".state.sqlite"])
})

it("runs the documented CLI modes with the same native Node runtime used for deployment", () => {
	source("alice")
	const run = (...flags: string[]) =>
		JSON.parse(
			execFileSync(process.execPath, ["scripts/migrate-media-metadata.mjs", "--root", root, ...flags], {
				encoding: "utf8",
			}),
		) as { status: string }[]
	expect(run("--dry-run")[0].status).toBe("dry-run")
	expect(run()[0].status).toBe("migrated")
	expect(run("--verify")[0].status).toBe("verified")
	expect(run()[0].status).toBe("already-migrated")
})
