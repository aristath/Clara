import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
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

	it("reports an existing file as a directory-creation collision without changing it", async () => {
		const root = tempRoot()
		writeFileSync(join(root, "existing.txt"), "original")
		const files = await loadWorkspaceFiles(root)
		await expect(files.createWorkspaceDirectory("existing.txt")).rejects.toMatchObject({ code: "EEXIST" })
		expect(readFileSync(join(root, "existing.txt"), "utf8")).toBe("original")
	})

	it("shows ordinary files and allows editing workspace settings", async () => {
		const root = tempRoot()
		writeFileSync(join(root, "settings.json"), "{}", "utf-8")
		writeFileSync(join(root, "notes.txt"), "ok", "utf-8")
		const files = await loadWorkspaceFiles(root)

		const listing = await files.listWorkspaceFiles("")
		expect(listing.entries.map((entry) => entry.path)).toEqual(["notes.txt", "settings.json"])

		await files.writeWorkspaceTextFile("settings.json", '{"contextSize":1000}\n')
		await expect(readFile(join(root, "settings.json"), "utf-8")).resolves.toBe('{"contextSize":1000}\n')
	})

	it("protects pipe credentials and other profiles from every file operation", async () => {
		const root = tempRoot()
		mkdirSync(join(root, "edge"), { recursive: true })
		mkdirSync(join(root, "users", "user-2"), { recursive: true })
		mkdirSync(join(root, "shared"), { recursive: true })
		writeFileSync(join(root, "edge", "identity.key.pem"), "private", "utf-8")
		writeFileSync(join(root, "users", "user-2", "settings.json"), '{"apiKey":"secret"}', "utf-8")
		writeFileSync(join(root, "shared", "users.json"), '{"pinHash":"secret"}', "utf-8")
		symlinkSync(join(root, "edge", "identity.key.pem"), join(root, "innocent-link.txt"))
		const files = await loadWorkspaceFiles(root)

		for (const path of ["edge/identity.key.pem", "users/user-2/settings.json", "shared/users.json"]) {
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

	it("lets each profile browse and edit its own files without listing other profiles", async () => {
		const root = tempRoot()
		for (const user of ["user-1", "user-2"]) {
			mkdirSync(join(root, "users", user, "legacy", "memories"), { recursive: true })
			writeFileSync(join(root, "users", user, "legacy", "memories", "one.md"), `# ${user}\n`)
		}
		const files = await loadWorkspaceFiles(root)
		const { runWithUserContext } = await import("../core/users")
		// Overlapping requests must retain their own authenticated identity across filesystem awaits.
		await Promise.all(
			["user-1", "user-2"].map((user) =>
				runWithUserContext(user, async () => {
					expect((await files.listWorkspaceFiles("users")).entries.map((entry) => entry.name)).toEqual([user])
					const path = `users/${user}/legacy/memories/one.md`
					expect((await files.readWorkspaceFile(path)).content).toBe(`# ${user}\n`)
					await files.writeWorkspaceTextFile(path, `Edited ${user}`)
					const raw = await files.openWorkspaceReadStream(path)
					const chunks = []
					for await (const chunk of raw.stream) chunks.push(chunk)
					expect(Buffer.concat(chunks).toString()).toBe(`Edited ${user}`)
					await files.createWorkspaceDirectory(`users/${user}/notes`)
					await files.createWorkspaceBinaryFile(`users/${user}/notes/upload.md`, Buffer.from("uploaded"))
					await files.renameWorkspacePath(`users/${user}/notes/upload.md`, `users/${user}/notes/renamed.md`)
					await files.deleteWorkspacePath(`users/${user}/notes/renamed.md`)
				}),
			),
		)
	})

	it("rejects every cross-profile operation before creating parents or changing files", async () => {
		const root = tempRoot()
		mkdirSync(join(root, "users", "user-2"), { recursive: true })
		const secret = join(root, "users", "user-2", "private.md")
		writeFileSync(secret, "private")
		writeFileSync(join(root, "shared-note.md"), "shared")
		const files = await loadWorkspaceFiles(root)
		const { runWithUserContext } = await import("../core/users")
		await runWithUserContext("user-1", async () => {
			const path = "users/user-2/private.md"
			const missing = "users/user-2/new/nested/file.md"
			const operations = [
				() => files.listWorkspaceFiles("users/user-2"),
				() => files.readWorkspaceFile(path),
				() => files.openWorkspaceReadStream(path),
				() => files.inspectWorkspaceFile(path),
				() => files.writeWorkspaceTextFile(path, "changed"),
				() => files.writeWorkspaceBinaryFile(path, Buffer.from("changed")),
				() => files.createWorkspaceTextFile(missing, "changed"),
				() => files.createWorkspaceBinaryFile(missing, Buffer.from("changed")),
				() =>
					files.createWorkspaceStreamFile(
						missing,
						(async function* () {
							await Promise.resolve()
							yield Buffer.from("changed")
						})(),
					),
				() => files.createWorkspaceDirectory("users/user-2/new/nested"),
				() => files.publishWorkspaceStagedFile(missing, secret, { overwrite: true, sha256: "unused" }),
				() => files.renameWorkspacePath(path, "stolen.md"),
				() => files.renameWorkspacePath("shared-note.md", missing),
				() => files.deleteWorkspacePath(path),
				() => files.readWorkspaceFile("users/user-1-suffix/private.md"),
			]
			for (const operation of operations) await expect(operation()).rejects.toThrow(/managed by Clara/)
		})
		expect(readFileSync(secret, "utf8")).toBe("private")
		expect(existsSync(join(root, "users", "user-2", "new"))).toBe(false)
		expect(readFileSync(join(root, "shared-note.md"), "utf8")).toBe("shared")
	})

	it("applies ownership to symlink targets and aliases of the users listing", async () => {
		const root = tempRoot()
		for (const user of ["user-1", "user-2"]) mkdirSync(join(root, "users", user), { recursive: true })
		writeFileSync(join(root, "users", "user-2", "private.md"), "private")
		symlinkSync(join(root, "users"), join(root, "profiles"))
		symlinkSync(join(root, "users", "user-2"), join(root, "users", "user-1", "other"))
		symlinkSync(join(root, "users", "user-2", "missing.md"), join(root, "dangling.md"))
		const files = await loadWorkspaceFiles(root)
		const { runWithUserContext } = await import("../core/users")
		await runWithUserContext("user-1", async () => {
			expect((await files.listWorkspaceFiles("profiles")).entries.map((entry) => entry.name)).toEqual(["user-1"])
			await expect(files.readWorkspaceFile("users/user-1/other/private.md")).rejects.toThrow(/managed by Clara/)
			await expect(files.writeWorkspaceTextFile("users/user-1/other/new/nested.md", "changed")).rejects.toThrow(
				/managed by Clara/,
			)
			await expect(files.deleteWorkspacePath("profiles/user-2/private.md")).rejects.toThrow(/managed by Clara/)
			await expect(files.writeWorkspaceTextFile("dangling.md", "changed")).rejects.toMatchObject({
				code: "ENOENT",
			})
		})
		expect(existsSync(join(root, "users", "user-2", "new"))).toBe(false)
		expect(existsSync(join(root, "users", "user-2", "missing.md"))).toBe(false)
	})

	it("keeps identity revisions and their containing roots immutable through Files", async () => {
		const root = tempRoot()
		const identity = "users/user-1/identity/soul/000001.md"
		mkdirSync(join(root, "users", "user-1", "identity", "soul"), { recursive: true })
		mkdirSync(join(root, "shared"), { recursive: true })
		writeFileSync(join(root, identity), "original identity")
		writeFileSync(join(root, "shared", "service-auth.json"), "private")
		symlinkSync(join(root, "users", "user-1", "identity"), join(root, "identity-alias"))
		const files = await loadWorkspaceFiles(root)
		const { runWithUserContext } = await import("../core/users")
		await runWithUserContext("user-1", async () => {
			expect(await files.readWorkspaceFile(identity)).toMatchObject({
				content: "original identity",
				readOnly: true,
			})
			await expect(files.writeWorkspaceTextFile(identity, "changed")).rejects.toThrow(/managed by Clara/)
			await expect(files.writeWorkspaceTextFile("identity-alias/user/new/file.md", "changed")).rejects.toThrow(
				/managed by Clara/,
			)
			for (const path of ["users", "users/user-1", "users/user-1/identity", "shared"]) {
				await expect(files.deleteWorkspacePath(path)).rejects.toThrow(/managed by Clara/)
				await expect(files.renameWorkspacePath(path, "moved")).rejects.toThrow(/managed by Clara/)
			}
		})
		expect(readFileSync(join(root, identity), "utf8")).toBe("original identity")
		expect(existsSync(join(root, "users", "user-1", "identity", "user"))).toBe(false)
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

	it("ignores unrelated publication options and retains the authenticated destination and staging source", async () => {
		const root = tempRoot(),
			outside = tempRoot()
		mkdirSync(join(root, "users", "user-2"), { recursive: true })
		const staged = join(root, "staged.txt"),
			other = join(outside, "forged.txt")
		writeFileSync(staged, "trusted source")
		writeFileSync(other, "forged source")
		writeFileSync(join(root, "ordinary.txt"), "keep root file")
		writeFileSync(join(outside, "ordinary.txt"), "keep outside file")
		const sha256 = createHash("sha256").update("trusted source").digest("hex")
		const files = await loadWorkspaceFiles(root)
		const { runWithUserContext } = await import("../core/users")
		await runWithUserContext("user-1", async () => {
			const forgedOwner = { overwrite: false, sha256, userId: "user-2" }
			await expect(
				files.publishWorkspaceStagedFile("users/user-2/injected.txt", staged, forgedOwner),
			).rejects.toThrow(/managed by Clara/)
			const extraOptions = {
				overwrite: false,
				sha256,
				userId: "user-2",
				root: outside,
				path: "ordinary.txt",
				op: "delete",
				stagedPath: other,
			}
			await expect(
				files.publishWorkspaceStagedFile("notes/published.txt", staged, extraOptions),
			).resolves.toMatchObject({
				path: "notes/published.txt",
				sizeBytes: 14,
			})
		})
		expect(readFileSync(join(root, "notes", "published.txt"), "utf8")).toBe("trusted source")
		expect(readFileSync(join(root, "ordinary.txt"), "utf8")).toBe("keep root file")
		expect(readFileSync(join(outside, "ordinary.txt"), "utf8")).toBe("keep outside file")
		expect(existsSync(join(root, "users", "user-2", "injected.txt"))).toBe(false)
	})
})
