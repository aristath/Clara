import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
	createFolderTaskFile,
	deleteFolderTaskFile,
	ensureUserFolderCopy,
	listFolderTaskFiles,
	readFolderTaskFile,
	readFolderTaskMeta,
	updateFolderTaskMeta,
	writeFolderTaskFile,
} from "./folder-files"
import { saveOrchestrator } from "./definitions"

/**
 * These tests are written to BREAK the module: traversal/escape attempts,
 * validation-failure side effects, copy-on-write completeness/atomicity, and
 * core-folder immutability after every operation (success or failure).
 */

const tempDirs: string[] = []
const TASK_ID = "demo-task"

interface Fixture {
	coreTaskDir: string
	userTaskDir: string
}

function fixture(): Fixture {
	const root = mkdtempSync(join(tmpdir(), "clara-folder-files-"))
	tempDirs.push(root)
	const coreTaskDir = join(root, "tasks")
	const userTaskDir = join(root, "user-tasks")
	mkdirSync(coreTaskDir, { recursive: true })
	mkdirSync(userTaskDir, { recursive: true })
	const taskDir = join(coreTaskDir, TASK_ID)
	mkdirSync(taskDir)
	writeFileSync(join(taskDir, "task.js"), "const x = await run('step.sh');\n")
	writeFileSync(
		join(taskDir, "task.json"),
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
	writeFileSync(join(taskDir, "step.sh"), "echo hello\n")
	writeFileSync(join(taskDir, "prompt.md"), "Do the thing.\n")
	return { coreTaskDir, userTaskDir }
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
	return dirHash(join(opts.coreTaskDir, TASK_ID))
}

function userDir(opts: Fixture): string {
	return join(opts.userTaskDir, TASK_ID)
}

function userOverrideExists(opts: Fixture): boolean {
	return existsSync(userDir(opts))
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

// ── Filename safety: the surface most likely to be attacked ──────────────────

describe("filename validation rejects escapes and never writes outside the task folder", () => {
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
		expect(() => writeFolderTaskFile(TASK_ID, name, "x", opts)).toThrow()
		expect(() => createFolderTaskFile(TASK_ID, name, "x", opts)).toThrow()
		expect(() => deleteFolderTaskFile(TASK_ID, name, opts)).toThrow()
		// Nothing was written anywhere: core untouched, no override, no escape artifact.
		expect(coreHash(opts)).toBe(before)
		expect(userOverrideExists(opts)).toBe(false)
		expect(existsSync(join(opts.userTaskDir, "evil.sh"))).toBe(false)
		expect(existsSync(join(opts.coreTaskDir, "evil.sh"))).toBe(false)
	})

	it("rejects disallowed extensions (.exe/.bin/none) but accepts the orchestrator set", () => {
		const opts = fixture()
		for (const bad of ["mal.exe", "mal.bin", "mal"]) {
			expect(() => writeFolderTaskFile(TASK_ID, bad, "x", opts)).toThrow(/Unsupported/)
		}
		for (const ok of ["a.sh", "b.md", "c.py", "d.mjs", "e.js", "f.json", "g.txt"]) {
			// .json content must parse; give valid JSON for the .json case.
			expect(() => writeFolderTaskFile(TASK_ID, ok, ok.endsWith(".json") ? "{}" : "x", opts)).not.toThrow()
		}
	})

	it("allows awkward-but-legal names (internal dots, uppercase extension)", () => {
		const opts = fixture()
		expect(() => writeFolderTaskFile(TASK_ID, "a..b.sh", "x", opts)).not.toThrow()
		expect(() => writeFolderTaskFile(TASK_ID, "LOUD.SH", "x", opts)).not.toThrow()
	})
})

describe("protected files are guarded case-insensitively (case-insensitive FS safety)", () => {
	it("cannot delete task.js/task.json regardless of case", () => {
		const opts = fixture()
		for (const name of ["task.js", "task.json", "task.JS", "TASK.JSON", "Task.Js"]) {
			expect(() => deleteFolderTaskFile(TASK_ID, name, opts)).toThrow(/cannot be deleted/)
		}
		expect(userOverrideExists(opts)).toBe(false)
	})

	it("cannot create a file that case-folds onto a protected name", () => {
		const opts = fixture()
		expect(() => createFolderTaskFile(TASK_ID, "task.JS", "x", opts)).toThrow(/already exists/)
		expect(() => createFolderTaskFile(TASK_ID, "TASK.JSON", "{}", opts)).toThrow(/already exists/)
	})

	it("validates JSON when writing task.json in any case", () => {
		const opts = fixture()
		expect(() => writeFolderTaskFile(TASK_ID, "task.JSON", "{ not json", opts)).toThrow(/invalid JSON/)
	})
})

// ── Validation failures must have zero side effects ──────────────────────────

describe("a failed operation never mutates anything (no half-written overrides)", () => {
	it("invalid task.json content does not create an override or sync to disk", () => {
		const opts = fixture()
		const before = coreHash(opts)
		expect(() => writeFolderTaskFile(TASK_ID, "task.json", "{ broken", opts)).toThrow(/invalid JSON/)
		expect(userOverrideExists(opts)).toBe(false)
		expect(coreHash(opts)).toBe(before)
	})

	it("invalid metadata patch does not create an override", () => {
		const opts = fixture()
		const before = coreHash(opts)
		expect(() => updateFolderTaskMeta(TASK_ID, { tags: [1 as unknown as string] }, opts)).toThrow(/tags/)
		expect(() => updateFolderTaskMeta(TASK_ID, { timeout: -5 }, opts)).toThrow(/non-negative/)
		expect(() => updateFolderTaskMeta(TASK_ID, { timeout: Number.POSITIVE_INFINITY }, opts)).toThrow(/non-negative/)
		expect(() => updateFolderTaskMeta(TASK_ID, { name: "   " }, opts)).toThrow(/name/)
		expect(() => updateFolderTaskMeta(TASK_ID, { enabled: "yes" as unknown as boolean }, opts)).toThrow(/boolean/)
		expect(userOverrideExists(opts)).toBe(false)
		expect(coreHash(opts)).toBe(before)
	})

	it("a create collision does not copy the core folder into the override", () => {
		const opts = fixture()
		const before = coreHash(opts)
		expect(() => createFolderTaskFile(TASK_ID, "step.sh", "x", opts)).toThrow(/already exists/)
		expect(userOverrideExists(opts)).toBe(false)
		expect(coreHash(opts)).toBe(before)
	})
})

// ── Copy-on-write: completeness, atomicity, idempotency, immutability ─────────

describe("copy-on-write keeps the override self-contained and core read-only", () => {
	it("editing one file copies EVERY other file byte-for-byte and leaves no temp dir", () => {
		const opts = fixture()
		const coreFiles = readdirSync(join(opts.coreTaskDir, TASK_ID))
		writeFolderTaskFile(TASK_ID, "task.js", "console.log('edited');\n", opts)

		for (const name of coreFiles) {
			if (name === "task.js") continue
			expect(readFileSync(join(userDir(opts), name), "utf8")).toBe(
				readFileSync(join(opts.coreTaskDir, TASK_ID, name), "utf8"),
			)
		}
		expect(readFileSync(join(userDir(opts), "task.js"), "utf8")).toBe("console.log('edited');\n")
		// Atomic copy must not leave a sibling temp dir behind.
		expect(readdirSync(opts.userTaskDir).filter((n) => n.includes(".tmp-"))).toEqual([])
	})

	it("is idempotent: a second copy never clobbers an earlier edit to another file", () => {
		const opts = fixture()
		writeFolderTaskFile(TASK_ID, "step.sh", "echo first-edit\n", opts)
		// A subsequent edit to a different file must not re-copy core over step.sh.
		writeFolderTaskFile(TASK_ID, "prompt.md", "second\n", opts)
		expect(readFileSync(join(userDir(opts), "step.sh"), "utf8")).toBe("echo first-edit\n")
		expect(readFileSync(join(userDir(opts), "prompt.md"), "utf8")).toBe("second\n")
		expect(ensureUserFolderCopy(TASK_ID, opts)).toBe(userDir(opts))
		expect(readFileSync(join(userDir(opts), "step.sh"), "utf8")).toBe("echo first-edit\n")
	})

	it("deleting a core-only file yields an override without it, core intact", () => {
		const opts = fixture()
		const before = coreHash(opts)
		deleteFolderTaskFile(TASK_ID, "step.sh", opts)
		expect(existsSync(join(userDir(opts), "step.sh"))).toBe(false)
		expect(existsSync(join(userDir(opts), "task.js"))).toBe(true)
		expect(listFolderTaskFiles(TASK_ID, opts).some((f) => f.name === "step.sh")).toBe(false)
		expect(coreHash(opts)).toBe(before)
	})

	it("every successful mutation leaves the core folder byte-identical", () => {
		const opts = fixture()
		const before = coreHash(opts)
		writeFolderTaskFile(TASK_ID, "task.js", "// v2\n", opts)
		createFolderTaskFile(TASK_ID, "extra.py", "print(1)\n", opts)
		deleteFolderTaskFile(TASK_ID, "prompt.md", opts)
		updateFolderTaskMeta(TASK_ID, { enabled: true }, opts)
		saveOrchestrator(TASK_ID, "// v3\n", undefined, opts)
		expect(coreHash(opts)).toBe(before)
	})
})

// ── Read semantics ───────────────────────────────────────────────────────────

describe("read resolution prefers the user override after an edit", () => {
	it("reads core first, then the override", () => {
		const opts = fixture()
		expect(readFolderTaskFile(TASK_ID, "step.sh", opts).source).toBe("core")
		writeFolderTaskFile(TASK_ID, "step.sh", "echo new\n", opts)
		const after = readFolderTaskFile(TASK_ID, "step.sh", opts)
		expect(after).toMatchObject({ source: "user", content: "echo new\n", language: "shell" })
	})

	it("throws (not silently empty) for a missing file", () => {
		const opts = fixture()
		expect(() => readFolderTaskFile(TASK_ID, "ghost.sh", opts)).toThrow(/not found/)
	})

	it("lists task.json/task.js first and reports protected + language", () => {
		const opts = fixture()
		const files = listFolderTaskFiles(TASK_ID, opts)
		expect(files.map((f) => f.name)).toEqual(["task.json", "task.js", "prompt.md", "step.sh"])
		expect(files.find((f) => f.name === "task.js")?.protected).toBe(true)
		expect(files.find((f) => f.name === "prompt.md")?.protected).toBe(false)
		expect(files.find((f) => f.name === "prompt.md")?.language).toBe("markdown")
	})
})

// ── Metadata merge semantics ─────────────────────────────────────────────────

describe("metadata merge changes only what the patch names", () => {
	it("preserves unknown and untouched keys (incl. nested) while applying the patch", () => {
		const opts = fixture()
		updateFolderTaskMeta(TASK_ID, { enabled: true }, opts)
		const meta = readFolderTaskMeta(TASK_ID, opts)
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
		updateFolderTaskMeta(TASK_ID, { schedule: null, timeout: null }, opts)
		const meta = readFolderTaskMeta(TASK_ID, opts)
		expect("schedule" in meta).toBe(false)
		expect("timeout" in meta).toBe(false)
		expect(meta.name).toBe("Demo")
		expect(meta.statePath).toBe("keep-me")
	})

	it("drops an empty schedulePolicy and sanitizes garbage values", () => {
		const opts = fixture()
		updateFolderTaskMeta(TASK_ID, { schedulePolicy: {} }, opts)
		expect("schedulePolicy" in readFolderTaskMeta(TASK_ID, opts)).toBe(false)

		updateFolderTaskMeta(
			TASK_ID,
			{ schedulePolicy: { staleAfterSeconds: 120, runWhen: "bogus" as never, priority: 3.9 } },
			opts,
		)
		expect(readFolderTaskMeta(TASK_ID, opts).schedulePolicy).toEqual({ staleAfterSeconds: 120, priority: 3 })
	})

	it("reflects changes in the returned TaskDefinition (timeout lands on the step)", () => {
		const opts = fixture()
		const def = updateFolderTaskMeta(TASK_ID, { enabled: true, schedule: "17 */3 * * *", timeout: 99 }, opts)
		expect(def).toMatchObject({ enabled: true, schedule: "17 */3 * * *" })
		expect(def.steps[0]).toMatchObject({ type: "orchestrator", timeout: 99 })
	})

	it("refuses to edit metadata when task.json is already broken, pointing at the Files tab", () => {
		const opts = fixture()
		writeFileSync(join(opts.coreTaskDir, TASK_ID, "task.json"), "{ not json")
		expect(() => updateFolderTaskMeta(TASK_ID, { enabled: true }, opts)).toThrow(/Files tab/)
		expect(() => readFolderTaskMeta(TASK_ID, opts)).toThrow(/Files tab/)
	})

	it("treats a missing task.json as empty rather than throwing", () => {
		const opts = fixture()
		rmSync(join(opts.coreTaskDir, TASK_ID, "task.json"))
		expect(readFolderTaskMeta(TASK_ID, opts)).toEqual({})
	})
})

// ── saveOrchestrator regression (the latent ENOENT bug) ──────────────────────

describe("saveOrchestrator produces a runnable override", () => {
	it("brings every step file along so the task does not ENOENT at runtime", () => {
		const opts = fixture()
		saveOrchestrator(TASK_ID, "console.log('v2');\n", undefined, opts)
		expect(readFileSync(join(userDir(opts), "task.js"), "utf8")).toBe("console.log('v2');\n")
		expect(existsSync(join(userDir(opts), "step.sh"))).toBe(true)
		expect(existsSync(join(userDir(opts), "prompt.md"))).toBe(true)
		expect(existsSync(join(userDir(opts), "task.json"))).toBe(true)
	})
})
