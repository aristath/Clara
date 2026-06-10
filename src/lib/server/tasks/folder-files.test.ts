import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
	createFolderTaskFile,
	deleteFolderTaskFile,
	ensureUserFolderCopy,
	isFolderTask,
	listFolderTaskFiles,
	readFolderTaskFile,
	readFolderTaskMeta,
	updateFolderTaskMeta,
	writeFolderTaskFile,
} from "./folder-files"
import { saveOrchestrator } from "./definitions"

const tempDirs: string[] = []

interface Fixture {
	coreTaskDir: string
	userTaskDir: string
}

const TASK_ID = "demo-task"
const TASK_JS = "const x = await run('step.sh');\nconsole.log(x);\n"
const STEP_SH = "echo hello\n"
const TASK_JSON = JSON.stringify(
	{ name: "Demo", enabled: false, schedule: "0 9 * * *", tags: ["CORE"], statePath: "keep-me", timeout: 600 },
	null,
	2,
)

function fixture(): Fixture {
	const root = mkdtempSync(join(tmpdir(), "clara-folder-files-"))
	tempDirs.push(root)
	const coreTaskDir = join(root, "tasks")
	const userTaskDir = join(root, "user-tasks")
	mkdirSync(coreTaskDir, { recursive: true })
	mkdirSync(userTaskDir, { recursive: true })
	const taskDir = join(coreTaskDir, TASK_ID)
	mkdirSync(taskDir)
	writeFileSync(join(taskDir, "task.js"), TASK_JS)
	writeFileSync(join(taskDir, "task.json"), TASK_JSON)
	writeFileSync(join(taskDir, "step.sh"), STEP_SH)
	writeFileSync(join(taskDir, "prompt.md"), "Do the thing.\n")
	return { coreTaskDir, userTaskDir }
}

function coreSnapshot(opts: Fixture): Record<string, string> {
	const dir = join(opts.coreTaskDir, TASK_ID)
	const snap: Record<string, string> = {}
	for (const name of readdirSync(dir)) snap[name] = readFileSync(join(dir, name), "utf8")
	return snap
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe("isFolderTask", () => {
	it("recognizes a core folder task and rejects unknown ids", () => {
		const opts = fixture()
		expect(isFolderTask(TASK_ID, opts)).toBe(true)
		expect(isFolderTask("nope", opts)).toBe(false)
	})
})

describe("listFolderTaskFiles", () => {
	it("lists editable files with task.json/task.js first and marks protected", () => {
		const opts = fixture()
		const files = listFolderTaskFiles(TASK_ID, opts)
		expect(files.map((f) => f.name)).toEqual(["task.json", "task.js", "prompt.md", "step.sh"])
		expect(files.find((f) => f.name === "task.js")?.protected).toBe(true)
		expect(files.find((f) => f.name === "step.sh")?.protected).toBe(false)
		expect(files.every((f) => f.source === "core")).toBe(true)
		expect(files.find((f) => f.name === "step.sh")?.language).toBe("shell")
	})
})

describe("ensureUserFolderCopy (copy-on-write)", () => {
	it("copies the WHOLE core folder into the user dir, leaving core untouched", () => {
		const opts = fixture()
		const before = coreSnapshot(opts)
		const userDir = ensureUserFolderCopy(TASK_ID, opts)
		expect(userDir).toBe(join(opts.userTaskDir, TASK_ID))
		// Every core file is present in the user copy.
		for (const name of Object.keys(before)) {
			expect(readFileSync(join(userDir, name), "utf8")).toBe(before[name])
		}
		// Core is byte-identical afterwards.
		expect(coreSnapshot(opts)).toEqual(before)
	})

	it("is idempotent and never clobbers a separately edited file", () => {
		const opts = fixture()
		ensureUserFolderCopy(TASK_ID, opts)
		writeFileSync(join(opts.userTaskDir, TASK_ID, "step.sh"), "echo edited\n")
		// Second call must not re-copy and overwrite the edit.
		ensureUserFolderCopy(TASK_ID, opts)
		expect(readFileSync(join(opts.userTaskDir, TASK_ID, "step.sh"), "utf8")).toBe("echo edited\n")
	})
})

describe("readFolderTaskFile", () => {
	it("reads from core, then prefers the user override after an edit", () => {
		const opts = fixture()
		expect(readFolderTaskFile(TASK_ID, "step.sh", opts).source).toBe("core")
		writeFolderTaskFile(TASK_ID, "step.sh", "echo new\n", opts)
		const after = readFolderTaskFile(TASK_ID, "step.sh", opts)
		expect(after.source).toBe("user")
		expect(after.content).toBe("echo new\n")
	})

	it("throws for a missing file", () => {
		const opts = fixture()
		expect(() => readFolderTaskFile(TASK_ID, "ghost.sh", opts)).toThrow(/not found/)
	})
})

describe("writeFolderTaskFile", () => {
	it("triggers copy-on-write so the override keeps every step file", () => {
		const opts = fixture()
		writeFolderTaskFile(TASK_ID, "task.js", "console.log('edited');\n", opts)
		const userDir = join(opts.userTaskDir, TASK_ID)
		// The step files came along — the override is self-contained.
		expect(existsSync(join(userDir, "step.sh"))).toBe(true)
		expect(existsSync(join(userDir, "prompt.md"))).toBe(true)
		expect(existsSync(join(userDir, "task.json"))).toBe(true)
	})

	it("rejects invalid task.json", () => {
		const opts = fixture()
		expect(() => writeFolderTaskFile(TASK_ID, "task.json", "{ not json", opts)).toThrow(/invalid JSON/)
	})

	it.each(["../evil.sh", "/etc/passwd", "a/b.sh", "..", ".hidden", "bad name.sh"]) (
		"rejects unsafe filename %s",
		(name) => {
			const opts = fixture()
			expect(() => writeFolderTaskFile(TASK_ID, name, "x", opts)).toThrow()
			// Nothing escaped into the fixture root.
			expect(existsSync(join(opts.userTaskDir, "..", "evil.sh"))).toBe(false)
		},
	)

	it.each([".exe", ".bin", ""]) ("rejects disallowed extension '%s'", (ext) => {
		const opts = fixture()
		expect(() => writeFolderTaskFile(TASK_ID, `file${ext}`, "x", opts)).toThrow(/Unsupported/)
	})
})

describe("createFolderTaskFile", () => {
	it("creates a new step file", () => {
		const opts = fixture()
		const info = createFolderTaskFile(TASK_ID, "extra.py", "print(1)\n", opts)
		expect(info.name).toBe("extra.py")
		expect(info.language).toBe("python")
		expect(readFolderTaskFile(TASK_ID, "extra.py", opts).content).toBe("print(1)\n")
	})

	it("rejects a name that already exists", () => {
		const opts = fixture()
		expect(() => createFolderTaskFile(TASK_ID, "step.sh", "x", opts)).toThrow(/already exists/)
		expect(() => createFolderTaskFile(TASK_ID, "task.js", "x", opts)).toThrow(/already exists/)
	})
})

describe("deleteFolderTaskFile", () => {
	it("forbids deleting protected files", () => {
		const opts = fixture()
		expect(() => deleteFolderTaskFile(TASK_ID, "task.js", opts)).toThrow(/cannot be deleted/)
		expect(() => deleteFolderTaskFile(TASK_ID, "task.json", opts)).toThrow(/cannot be deleted/)
	})

	it("copies-then-removes a core-only file, leaving core intact", () => {
		const opts = fixture()
		const before = coreSnapshot(opts)
		deleteFolderTaskFile(TASK_ID, "step.sh", opts)
		// Gone from the user override...
		expect(existsSync(join(opts.userTaskDir, TASK_ID, "step.sh"))).toBe(false)
		// ...but the override still has the other files, and core is untouched.
		expect(existsSync(join(opts.userTaskDir, TASK_ID, "task.js"))).toBe(true)
		expect(coreSnapshot(opts)).toEqual(before)
		// The effective listing no longer includes it.
		expect(listFolderTaskFiles(TASK_ID, opts).some((f) => f.name === "step.sh")).toBe(false)
	})

	it("throws for a missing file", () => {
		const opts = fixture()
		expect(() => deleteFolderTaskFile(TASK_ID, "ghost.sh", opts)).toThrow(/not found/)
	})
})

describe("updateFolderTaskMeta", () => {
	it("merges a patch, preserves unknown keys, and re-syncs definition fields", () => {
		const opts = fixture()
		const def = updateFolderTaskMeta(TASK_ID, { enabled: true, schedule: "17 */3 * * *", tags: ["CORE", "FINANCE"] }, opts)
		expect(def.enabled).toBe(true)
		expect(def.schedule).toBe("17 */3 * * *")
		expect(def.tags).toEqual(["CORE", "FINANCE"])
		const meta = readFolderTaskMeta(TASK_ID, opts)
		// Unknown key preserved.
		expect(meta.statePath).toBe("keep-me")
		// Untouched key preserved.
		expect(meta.name).toBe("Demo")
	})

	it("deletes a key when the patch value is null", () => {
		const opts = fixture()
		updateFolderTaskMeta(TASK_ID, { schedule: null, timeout: null }, opts)
		const meta = readFolderTaskMeta(TASK_ID, opts)
		expect("schedule" in meta).toBe(false)
		expect("timeout" in meta).toBe(false)
	})

	it("rejects an empty name and invalid timeout", () => {
		const opts = fixture()
		expect(() => updateFolderTaskMeta(TASK_ID, { name: "   " }, opts)).toThrow(/name/)
		expect(() => updateFolderTaskMeta(TASK_ID, { timeout: -5 }, opts)).toThrow(/non-negative/)
	})

	it("writes only to the user dir, never core", () => {
		const opts = fixture()
		const before = coreSnapshot(opts)
		updateFolderTaskMeta(TASK_ID, { enabled: true }, opts)
		expect(coreSnapshot(opts)).toEqual(before)
	})
})

describe("saveOrchestrator copy-on-write regression", () => {
	it("produces a self-contained user override with all step files", () => {
		const opts = fixture()
		saveOrchestrator(TASK_ID, "console.log('v2');\n", undefined, opts)
		const userDir = join(opts.userTaskDir, TASK_ID)
		expect(readFileSync(join(userDir, "task.js"), "utf8")).toBe("console.log('v2');\n")
		// The bug this fixes: step files must come along, or the task breaks at runtime.
		expect(existsSync(join(userDir, "step.sh"))).toBe(true)
		expect(existsSync(join(userDir, "prompt.md"))).toBe(true)
		expect(existsSync(join(userDir, "task.json"))).toBe(true)
	})
})
