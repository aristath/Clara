import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"

const tempDirs: string[] = []

afterEach(() => {
	vi.resetModules()
	vi.doUnmock("../core/paths.ts")
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

async function loadWorkspaceFiles(root: string) {
	vi.doMock("../core/paths.ts", () => ({
		CLARA_DIR: root,
		USERS_DIR: join(root, "users"),
		SHARED_DIR: join(root, "shared"),
	}))
	return import("./workspace")
}

function tempRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "clara-files-"))
	tempDirs.push(root)
	return root
}

describe("workspace file manager", () => {
	it("identifies common chat attachment types", async () => {
		const files = await loadWorkspaceFiles(tempRoot())

		expect(files.mimeTypeFor("clip.mp4")).toBe("video/mp4")
		expect(files.mimeTypeFor("recording.webm")).toBe("video/webm")
		expect(files.mimeTypeFor("report.pdf")).toBe("application/pdf")
		expect(files.mimeTypeFor("slides.pptx")).toBe(
			"application/vnd.openxmlformats-officedocument.presentationml.presentation",
		)
	})

	it("lists, reads, and writes files inside the active @/ root", async () => {
		const root = tempRoot()
		mkdirSync(join(root, "notes"), { recursive: true })
		writeFileSync(join(root, "notes", "one.md"), "# One\n", "utf-8")
		const files = await loadWorkspaceFiles(root)

		const listing = await files.listWorkspaceFiles("notes")
		expect(listing.entries.map((entry) => entry.path)).toEqual(["notes/one.md"])

		const read = await files.readWorkspaceFile("@/notes/one.md")
		expect(read.content).toBe("# One\n")

		await files.writeWorkspaceTextFile("notes/two.txt", "two")
		await expect(readFile(join(root, "notes", "two.txt"), "utf-8")).resolves.toBe("two")
	})

	it("atomically creates a file from streamed chunks", async () => {
		const root = tempRoot()
		const files = await loadWorkspaceFiles(root)

		await files.createWorkspaceStreamFile(
			"Incoming/Web/id/clip.mp4",
			(async function* () {
				await Promise.resolve()
				yield Buffer.from("video-")
				yield Buffer.from("bytes")
			})(),
		)

		await expect(readFile(join(root, "Incoming/Web/id/clip.mp4"), "utf-8")).resolves.toBe("video-bytes")
	})

	it("keeps explicit create operations from overwriting existing files", async () => {
		const root = tempRoot()
		writeFileSync(join(root, "note.txt"), "old", "utf-8")
		writeFileSync(join(root, "target.txt"), "target", "utf-8")
		const files = await loadWorkspaceFiles(root)

		await expect(files.createWorkspaceTextFile("note.txt", "new")).rejects.toMatchObject({ code: "EEXIST" })
		await expect(files.createWorkspaceBinaryFile("note.txt", Buffer.from("new"))).rejects.toMatchObject({
			code: "EEXIST",
		})
		await expect(files.renameWorkspacePath("note.txt", "target.txt")).rejects.toThrow(/Destination already exists/)
		await files.writeWorkspaceTextFile("note.txt", "new")
		await expect(readFile(join(root, "note.txt"), "utf-8")).resolves.toBe("new")
	})

	it("rejects traversal and symlink escapes", async () => {
		const root = tempRoot()
		const outside = tempRoot()
		writeFileSync(join(outside, "secret.txt"), "nope", "utf-8")
		symlinkSync(join(outside, "secret.txt"), join(root, "link.txt"))
		const files = await loadWorkspaceFiles(root)

		expect(() => files.cleanWorkspaceRelativePath("../secret.txt")).toThrow(/may not contain/)
		await expect(files.readWorkspaceFile("link.txt")).rejects.toThrow(/escapes/)
		await expect(files.writeWorkspaceTextFile("../secret.txt", "nope")).rejects.toThrow(/may not contain/)
	})

	it("does not allow deleting the workspace root", async () => {
		const root = tempRoot()
		const files = await loadWorkspaceFiles(root)

		await expect(files.deleteWorkspacePath("")).rejects.toThrow(/workspace root/)
	})

	it("deletes folders recursively", async () => {
		const root = tempRoot()
		mkdirSync(join(root, "notes", "nested"), { recursive: true })
		writeFileSync(join(root, "notes", "nested", "one.md"), "# One\n", "utf-8")
		const files = await loadWorkspaceFiles(root)

		await expect(files.deleteWorkspacePath("notes")).resolves.toEqual({ path: "notes" })
		await expect(files.listWorkspaceFiles("notes")).rejects.toMatchObject({ code: "ENOENT" })
	})

	it("shows every file while protecting session database files managed by Clara", async () => {
		const root = tempRoot()
		writeFileSync(join(root, ".sessions.sqlite"), "db", "utf-8")
		writeFileSync(join(root, "settings.json"), "{}", "utf-8")
		writeFileSync(join(root, "notes.txt"), "ok", "utf-8")
		const files = await loadWorkspaceFiles(root)

		const listing = await files.listWorkspaceFiles("")
		expect(listing.entries.map((entry) => entry.path)).toEqual([".sessions.sqlite", "notes.txt", "settings.json"])
		await expect(files.readWorkspaceFile(".sessions.sqlite")).rejects.toThrow(/managed by Clara/)

		await files.writeWorkspaceTextFile("settings.json", '{"contextSize":1000}\n')
		await expect(readFile(join(root, "settings.json"), "utf-8")).resolves.toBe('{"contextSize":1000}\n')
	})

	it("protects pipe credentials and profile-private storage from every file operation", async () => {
		const root = tempRoot()
		mkdirSync(join(root, "edge"), { recursive: true })
		mkdirSync(join(root, "users", "user-1"), { recursive: true })
		mkdirSync(join(root, "shared"), { recursive: true })
		writeFileSync(join(root, "edge", "identity.key.pem"), "private", "utf-8")
		writeFileSync(join(root, "users", "user-1", "settings.json"), '{"apiKey":"secret"}', "utf-8")
		writeFileSync(join(root, "shared", "users.json"), '{"pinHash":"secret"}', "utf-8")
		symlinkSync(join(root, "edge", "identity.key.pem"), join(root, "innocent-link.txt"))
		const files = await loadWorkspaceFiles(root)

		for (const path of ["edge/identity.key.pem", "users/user-1/settings.json", "shared/users.json"]) {
			await expect(files.readWorkspaceFile(path)).rejects.toThrow(/managed by Clara/)
			await expect(files.openWorkspaceReadStream(path)).rejects.toThrow(/managed by Clara/)
			await expect(files.writeWorkspaceTextFile(path, "changed")).rejects.toThrow(/managed by Clara/)
			await expect(files.deleteWorkspacePath(path)).rejects.toThrow(/managed by Clara/)
		}
		await expect(files.createWorkspaceDirectory("edge/uploads")).rejects.toThrow(/managed by Clara/)
		await expect(files.renameWorkspacePath("edge", "edge-old")).rejects.toThrow(/managed by Clara/)
		await expect(files.renameWorkspacePath("shared", "users/user-1/shared")).rejects.toThrow(/managed by Clara/)
		await expect(files.readWorkspaceFile("innocent-link.txt")).rejects.toThrow(/managed by Clara/)
		await expect(files.writeWorkspaceTextFile("innocent-link.txt", "changed")).rejects.toThrow(/managed by Clara/)
	})

	it("shows ordinary hidden files", async () => {
		const root = tempRoot()
		writeFileSync(join(root, ".env"), "KEY=value\n", "utf-8")
		writeFileSync(join(root, ".notes.md"), "hidden note\n", "utf-8")
		const files = await loadWorkspaceFiles(root)

		const listing = await files.listWorkspaceFiles("")
		expect(listing.entries.map((entry) => entry.path)).toEqual([".env", ".notes.md"])
	})

	it("atomically publishes verified staging files with idempotent create and explicit overwrite", async () => {
		const root = tempRoot()
		mkdirSync(join(root, "edge", "uploads"), { recursive: true })
		const staged = join(root, "edge", "uploads", "one.part")
		writeFileSync(staged, "first")
		const files = await loadWorkspaceFiles(root)
		const firstSha = createHash("sha256").update("first").digest("hex")

		await expect(
			files.publishWorkspaceStagedFile("notes/upload.txt", staged, { overwrite: false, sha256: firstSha }),
		).resolves.toMatchObject({ path: "notes/upload.txt", sizeBytes: 5 })
		expect(readFileSync(join(root, "notes", "upload.txt"), "utf8")).toBe("first")
		expect(readFileSync(staged, "utf8")).toBe("first")

		// Replaying the same verified publication is success, not a duplicate.
		await expect(
			files.publishWorkspaceStagedFile("notes/upload.txt", staged, { overwrite: false, sha256: firstSha }),
		).resolves.toMatchObject({ path: "notes/upload.txt" })

		const replacement = join(root, "edge", "uploads", "two.part")
		writeFileSync(replacement, "second")
		const secondSha = createHash("sha256").update("second").digest("hex")
		await expect(
			files.publishWorkspaceStagedFile("notes/upload.txt", replacement, {
				overwrite: false,
				sha256: secondSha,
			}),
		).rejects.toThrow(/already exists/)
		await files.publishWorkspaceStagedFile("notes/upload.txt", replacement, {
			overwrite: true,
			sha256: secondSha,
		})
		expect(readFileSync(join(root, "notes", "upload.txt"), "utf8")).toBe("second")
	})
})
