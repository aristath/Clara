import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
	createFolderPlaybookFile,
	deleteFolderPlaybookFile,
	ensureUserFolderCopy,
	listFolderPlaybookFiles,
	readFolderPlaybookFile,
	readFolderPlaybookMeta,
	updateFolderPlaybookMeta,
	writeFolderPlaybookFile,
} from "./folder-files"
import { saveOrchestrator } from "./definitions"

/**
 * These tests are written to BREAK the module: traversal/escape attempts,
 * validation-failure side effects, copy-on-write completeness/atomicity, and
 * core-folder immutability after every operation (success or failure).
 */

const tempDirs: string[] = []
const PLAYBOOK_ID = "demo-playbook"

interface Fixture {
	corePlaybookDir: string
	userPlaybookDir: string
}

function fixture(): Fixture {
	const root = mkdtempSync(join(tmpdir(), "clara-folder-files-"))
	tempDirs.push(root)
	const corePlaybookDir = join(root, "playbooks")
	const userPlaybookDir = join(root, "user-playbooks")
	mkdirSync(corePlaybookDir, { recursive: true })
	mkdirSync(userPlaybookDir, { recursive: true })
	const playbookDir = join(corePlaybookDir, PLAYBOOK_ID)
	mkdirSync(playbookDir)
	writeFileSync(join(playbookDir, "playbook.js"), "const x = await run('step.sh');\n")
	writeFileSync(
		join(playbookDir, "playbook.json"),
		JSON.stringify(
			{
				name: "Demo",
				enabled: false,
				schedule: "0 9 * * *",
				tags: ["CORE"],
				statePath: "keep-me",
				timeout: 600,
				custom: { nested: [1, 2] },
			},
			null,
			2,
		),
	)
	writeFileSync(join(playbookDir, "step.sh"), "echo hello\n")
	writeFileSync(join(playbookDir, "prompt.md"), "Do the thing.\n")
	return { corePlaybookDir, userPlaybookDir }
}

function dirHash(dir: string): string {
	const h = createHash("sha256")
	for (const name of readdirSync(dir).sort()) {
		h.update(name)
			.update("\0")
			.update(readFileSync(join(dir, name)))
	}
	return h.digest("hex")
}

function coreHash(opts: Fixture): string {
	return dirHash(join(opts.corePlaybookDir, PLAYBOOK_ID))
}

function userDir(opts: Fixture): string {
	return join(opts.userPlaybookDir, PLAYBOOK_ID)
}

function userOverrideExists(opts: Fixture): boolean {
	return existsSync(userDir(opts))
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

// ── Filename safety: the surface most likely to be attacked ──────────────────

describe("filename validation rejects escapes and never writes outside the playbook folder", () => {
	const malicious = [
		"../evil.sh",
		"../../etc/passwd.sh",
		"..",
		".",
		"./evil.sh",
		"a/b.sh",
		"a\\b.sh",
		"/abs.sh",
		"sh", // no extension
		".hidden.sh", // leading dot
		"evil.sh\0.txt", // NUL injection
		"foo.sh.", // trailing dot -> extname "."
		" space.sh", // leading space fails charset
		"name with spaces.sh",
	]

	it.each(malicious)("rejects %j on write/create/delete with no filesystem effect", (name) => {
		const opts = fixture()
		const before = coreHash(opts)
		expect(() => writeFolderPlaybookFile(PLAYBOOK_ID, name, "x", opts)).toThrow()
		expect(() => createFolderPlaybookFile(PLAYBOOK_ID, name, "x", opts)).toThrow()
		expect(() => deleteFolderPlaybookFile(PLAYBOOK_ID, name, opts)).toThrow()
		// Nothing was written anywhere: core untouched, no override, no escape artifact.
		expect(coreHash(opts)).toBe(before)
		expect(userOverrideExists(opts)).toBe(false)
		expect(existsSync(join(opts.userPlaybookDir, "evil.sh"))).toBe(false)
		expect(existsSync(join(opts.corePlaybookDir, "evil.sh"))).toBe(false)
	})

	it("rejects disallowed extensions (.exe/.bin/none) but accepts the orchestrator set", () => {
		const opts = fixture()
		for (const bad of ["mal.exe", "mal.bin", "mal"]) {
			expect(() => writeFolderPlaybookFile(PLAYBOOK_ID, bad, "x", opts)).toThrow(/Unsupported/)
		}
		for (const ok of ["a.sh", "b.md", "c.py", "d.mjs", "e.js", "f.json", "g.txt"]) {
			// .json content must parse; give valid JSON for the .json case.
			expect(() =>
				writeFolderPlaybookFile(PLAYBOOK_ID, ok, ok.endsWith(".json") ? "{}" : "x", opts),
			).not.toThrow()
		}
	})

	it("allows awkward-but-legal names (internal dots, uppercase extension)", () => {
		const opts = fixture()
		expect(() => writeFolderPlaybookFile(PLAYBOOK_ID, "a..b.sh", "x", opts)).not.toThrow()
		expect(() => writeFolderPlaybookFile(PLAYBOOK_ID, "LOUD.SH", "x", opts)).not.toThrow()
	})
})

describe("protected files are guarded case-insensitively (case-insensitive FS safety)", () => {
	it("cannot delete playbook.js/playbook.json regardless of case", () => {
		const opts = fixture()
		for (const name of ["playbook.js", "playbook.json", "playbook.JS", "PLAYBOOK.JSON", "Playbook.Js"]) {
			expect(() => deleteFolderPlaybookFile(PLAYBOOK_ID, name, opts)).toThrow(/cannot be deleted/)
		}
		expect(userOverrideExists(opts)).toBe(false)
	})

	it("cannot create a file that case-folds onto a protected name", () => {
		const opts = fixture()
		expect(() => createFolderPlaybookFile(PLAYBOOK_ID, "playbook.JS", "x", opts)).toThrow(/already exists/)
		expect(() => createFolderPlaybookFile(PLAYBOOK_ID, "PLAYBOOK.JSON", "{}", opts)).toThrow(/already exists/)
	})

	it("validates JSON when writing playbook.json in any case", () => {
		const opts = fixture()
		expect(() => writeFolderPlaybookFile(PLAYBOOK_ID, "playbook.JSON", "{ not json", opts)).toThrow(/invalid JSON/)
	})
})

// ── Validation failures must have zero side effects ──────────────────────────

describe("a failed operation never mutates anything (no half-written overrides)", () => {
	it("invalid playbook.json content does not create an override or sync to disk", () => {
		const opts = fixture()
		const before = coreHash(opts)
		expect(() => writeFolderPlaybookFile(PLAYBOOK_ID, "playbook.json", "{ broken", opts)).toThrow(/invalid JSON/)
		expect(userOverrideExists(opts)).toBe(false)
		expect(coreHash(opts)).toBe(before)
	})

	it("invalid metadata patch does not create an override", () => {
		const opts = fixture()
		const before = coreHash(opts)
		expect(() => updateFolderPlaybookMeta(PLAYBOOK_ID, { tags: [1 as unknown as string] }, opts)).toThrow(/tags/)
		expect(() => updateFolderPlaybookMeta(PLAYBOOK_ID, { timeout: -5 }, opts)).toThrow(/non-negative/)
		expect(() => updateFolderPlaybookMeta(PLAYBOOK_ID, { timeout: Number.POSITIVE_INFINITY }, opts)).toThrow(
			/non-negative/,
		)
		expect(() => updateFolderPlaybookMeta(PLAYBOOK_ID, { name: "   " }, opts)).toThrow(/name/)
		expect(() => updateFolderPlaybookMeta(PLAYBOOK_ID, { enabled: "yes" as unknown as boolean }, opts)).toThrow(
			/boolean/,
		)
		expect(userOverrideExists(opts)).toBe(false)
		expect(coreHash(opts)).toBe(before)
	})

	it("a create collision does not copy the core folder into the override", () => {
		const opts = fixture()
		const before = coreHash(opts)
		expect(() => createFolderPlaybookFile(PLAYBOOK_ID, "step.sh", "x", opts)).toThrow(/already exists/)
		expect(userOverrideExists(opts)).toBe(false)
		expect(coreHash(opts)).toBe(before)
	})
})

// ── Copy-on-write: completeness, atomicity, idempotency, immutability ─────────

describe("copy-on-write keeps the override self-contained and core read-only", () => {
	it("editing one file copies EVERY other file byte-for-byte and leaves no temp dir", () => {
		const opts = fixture()
		const coreFiles = readdirSync(join(opts.corePlaybookDir, PLAYBOOK_ID))
		writeFolderPlaybookFile(PLAYBOOK_ID, "playbook.js", "console.log('edited');\n", opts)

		for (const name of coreFiles) {
			if (name === "playbook.js") continue
			expect(readFileSync(join(userDir(opts), name), "utf8")).toBe(
				readFileSync(join(opts.corePlaybookDir, PLAYBOOK_ID, name), "utf8"),
			)
		}
		expect(readFileSync(join(userDir(opts), "playbook.js"), "utf8")).toBe("console.log('edited');\n")
		// Atomic copy must not leave a sibling temp dir behind.
		expect(readdirSync(opts.userPlaybookDir).filter((n) => n.includes(".tmp-"))).toEqual([])
	})

	it("is idempotent: a second copy never clobbers an earlier edit to another file", () => {
		const opts = fixture()
		writeFolderPlaybookFile(PLAYBOOK_ID, "step.sh", "echo first-edit\n", opts)
		// A subsequent edit to a different file must not re-copy core over step.sh.
		writeFolderPlaybookFile(PLAYBOOK_ID, "prompt.md", "second\n", opts)
		expect(readFileSync(join(userDir(opts), "step.sh"), "utf8")).toBe("echo first-edit\n")
		expect(readFileSync(join(userDir(opts), "prompt.md"), "utf8")).toBe("second\n")
		expect(ensureUserFolderCopy(PLAYBOOK_ID, opts)).toBe(userDir(opts))
		expect(readFileSync(join(userDir(opts), "step.sh"), "utf8")).toBe("echo first-edit\n")
	})

	it("deleting a core-only file yields an override without it, core intact", () => {
		const opts = fixture()
		const before = coreHash(opts)
		deleteFolderPlaybookFile(PLAYBOOK_ID, "step.sh", opts)
		expect(existsSync(join(userDir(opts), "step.sh"))).toBe(false)
		expect(existsSync(join(userDir(opts), "playbook.js"))).toBe(true)
		expect(listFolderPlaybookFiles(PLAYBOOK_ID, opts).some((f) => f.name === "step.sh")).toBe(false)
		expect(coreHash(opts)).toBe(before)
	})

	it("every successful mutation leaves the core folder byte-identical", () => {
		const opts = fixture()
		const before = coreHash(opts)
		writeFolderPlaybookFile(PLAYBOOK_ID, "playbook.js", "// v2\n", opts)
		createFolderPlaybookFile(PLAYBOOK_ID, "extra.py", "print(1)\n", opts)
		deleteFolderPlaybookFile(PLAYBOOK_ID, "prompt.md", opts)
		updateFolderPlaybookMeta(PLAYBOOK_ID, { enabled: true }, opts)
		saveOrchestrator(PLAYBOOK_ID, "// v3\n", undefined, opts)
		expect(coreHash(opts)).toBe(before)
	})
})

// ── Read semantics ───────────────────────────────────────────────────────────

describe("read resolution prefers the user override after an edit", () => {
	it("reads core first, then the override", () => {
		const opts = fixture()
		expect(readFolderPlaybookFile(PLAYBOOK_ID, "step.sh", opts).source).toBe("core")
		writeFolderPlaybookFile(PLAYBOOK_ID, "step.sh", "echo new\n", opts)
		const after = readFolderPlaybookFile(PLAYBOOK_ID, "step.sh", opts)
		expect(after).toMatchObject({ source: "user", content: "echo new\n", language: "shell" })
	})

	it("throws (not silently empty) for a missing file", () => {
		const opts = fixture()
		expect(() => readFolderPlaybookFile(PLAYBOOK_ID, "ghost.sh", opts)).toThrow(/not found/)
	})

	it("lists playbook.json/playbook.js first and reports protected + language", () => {
		const opts = fixture()
		const files = listFolderPlaybookFiles(PLAYBOOK_ID, opts)
		expect(files.map((f) => f.name)).toEqual(["playbook.json", "playbook.js", "prompt.md", "step.sh"])
		expect(files.find((f) => f.name === "playbook.js")?.protected).toBe(true)
		expect(files.find((f) => f.name === "prompt.md")?.protected).toBe(false)
		expect(files.find((f) => f.name === "prompt.md")?.language).toBe("markdown")
	})
})

// ── Metadata merge semantics ─────────────────────────────────────────────────

describe("metadata merge changes only what the patch names", () => {
	it("preserves unknown and untouched keys (incl. nested) while applying the patch", () => {
		const opts = fixture()
		updateFolderPlaybookMeta(PLAYBOOK_ID, { enabled: true }, opts)
		const meta = readFolderPlaybookMeta(PLAYBOOK_ID, opts)
		expect(meta).toMatchObject({
			name: "Demo", // untouched
			enabled: true, // patched
			statePath: "keep-me", // unknown-to-the-form key preserved
			timeout: 600, // untouched
			custom: { nested: [1, 2] }, // nested unknown preserved exactly
		})
	})

	it("deletes a key when the patch value is null, leaving siblings", () => {
		const opts = fixture()
		updateFolderPlaybookMeta(PLAYBOOK_ID, { schedule: null, timeout: null }, opts)
		const meta = readFolderPlaybookMeta(PLAYBOOK_ID, opts)
		expect("schedule" in meta).toBe(false)
		expect("timeout" in meta).toBe(false)
		expect(meta.name).toBe("Demo")
		expect(meta.statePath).toBe("keep-me")
	})

	it("drops an empty schedulePolicy and sanitizes garbage values", () => {
		const opts = fixture()
		updateFolderPlaybookMeta(PLAYBOOK_ID, { schedulePolicy: {} }, opts)
		expect("schedulePolicy" in readFolderPlaybookMeta(PLAYBOOK_ID, opts)).toBe(false)

		updateFolderPlaybookMeta(
			PLAYBOOK_ID,
			{ schedulePolicy: { staleAfterSeconds: 120, runWhen: "bogus" as never, priority: 3.9 } },
			opts,
		)
		expect(readFolderPlaybookMeta(PLAYBOOK_ID, opts).schedulePolicy).toEqual({
			staleAfterSeconds: 120,
			priority: 3,
		})
	})

	it("reflects changes in the returned PlaybookDefinition (timeout lands on the step)", () => {
		const opts = fixture()
		const def = updateFolderPlaybookMeta(
			PLAYBOOK_ID,
			{ enabled: true, schedule: "17 */3 * * *", timeout: 99, runAs: "caller" },
			opts,
		)
		expect(def).toMatchObject({ enabled: true, schedule: "17 */3 * * *", runAs: "caller" })
		expect(() => updateFolderPlaybookMeta(PLAYBOOK_ID, { runAs: "user-1" } as never, opts)).toThrow(/runAs/)
		expect(updateFolderPlaybookMeta(PLAYBOOK_ID, { runAs: null }, opts).runAs).toBeUndefined()
		expect(def.steps[0]).toMatchObject({ type: "orchestrator", timeout: 99 })
	})

	it("refuses to edit metadata when playbook.json is already broken, pointing at the Files tab", () => {
		const opts = fixture()
		writeFileSync(join(opts.corePlaybookDir, PLAYBOOK_ID, "playbook.json"), "{ not json")
		expect(() => updateFolderPlaybookMeta(PLAYBOOK_ID, { enabled: true }, opts)).toThrow(/Files tab/)
		expect(() => readFolderPlaybookMeta(PLAYBOOK_ID, opts)).toThrow(/Files tab/)
	})

	it("treats a missing playbook.json as empty rather than throwing", () => {
		const opts = fixture()
		rmSync(join(opts.corePlaybookDir, PLAYBOOK_ID, "playbook.json"))
		expect(readFolderPlaybookMeta(PLAYBOOK_ID, opts)).toEqual({})
	})
})

// ── saveOrchestrator regression (the latent ENOENT bug) ──────────────────────

describe("saveOrchestrator produces a runnable override", () => {
	it("brings every step file along so the playbook does not ENOENT at runtime", () => {
		const opts = fixture()
		saveOrchestrator(PLAYBOOK_ID, "console.log('v2');\n", undefined, opts)
		expect(readFileSync(join(userDir(opts), "playbook.js"), "utf8")).toBe("console.log('v2');\n")
		expect(existsSync(join(userDir(opts), "step.sh"))).toBe(true)
		expect(existsSync(join(userDir(opts), "prompt.md"))).toBe(true)
		expect(existsSync(join(userDir(opts), "playbook.json"))).toBe(true)
	})
})
