import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it, vi } from "vitest"

const roots: string[] = []
afterEach(() => {
	vi.doUnmock("../core/paths.ts")
	vi.resetModules()
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
async function filesRoot() {
	const root = mkdtempSync(join(tmpdir(), "clara-files-consumers-"))
	roots.push(root)
	vi.doMock("../core/paths.ts", () => ({
		CLARA_DIR: root,
		USERS_DIR: join(root, "users"),
		SHARED_DIR: join(root, "shared"),
	}))
	return { root, files: await import("./workspace"), users: await import("../core/users") }
}

it("supplies attachment MIME types from the authoritative owner", async () => {
	const { files } = await filesRoot()
	for (const [path, type] of Object.entries({
		"clip.mp4": "video/mp4",
		"recording.webm": "video/webm",
		"report.pdf": "application/pdf",
		"slides.pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
	}))
		await expect(files.mimeTypeFor(path)).resolves.toBe(type)
})

it("streams exact bytes and metadata through authorized aliases for concurrent profiles", async () => {
	const { root, files, users } = await filesRoot()
	for (const user of ["user-1", "user-2"]) {
		mkdirSync(join(root, "users", user), { recursive: true })
		writeFileSync(join(root, "users", user, "clip.mp4"), Buffer.from([0, 255, user.length]))
		symlinkSync("clip.mp4", join(root, "users", user, "alias-α.mp4"))
	}
	await Promise.all(
		["user-1", "user-2"].map((user) =>
			users.runWithUserContext(user, async () => {
				const path = `users/${user}/alias-α.mp4`
				await expect(files.inspectWorkspaceFile(path)).resolves.toMatchObject({
					path,
					filename: "alias-α.mp4",
					sizeBytes: 3,
					mimeType: "video/mp4",
				})
				const { stream, ...metadata } = await files.openWorkspaceReadStream(path)
				const chunks: Buffer[] = []
				for await (const chunk of stream) chunks.push(Buffer.from(chunk as Uint8Array))
				expect(Buffer.concat(chunks)).toEqual(Buffer.from([0, 255, user.length]))
				expect(metadata).toEqual({ sizeBytes: 3, mimeType: "video/mp4", filename: "alias-α.mp4" })
			}),
		),
	)
})

it("protects managed and foreign paths in both attachment consumer operations", async () => {
	const { root, files, users } = await filesRoot()
	for (const path of ["edge/key.pem", "shared/users.json", "users/user-2/private.md"]) {
		mkdirSync(join(root, path, ".."), { recursive: true })
		writeFileSync(join(root, path), "private")
	}
	symlinkSync("users/user-2/private.md", join(root, "innocent.md"))
	await users.runWithUserContext("user-1", async () => {
		for (const path of ["edge/key.pem", "shared/users.json", "users/user-2/private.md", "innocent.md"]) {
			await expect(files.inspectWorkspaceFile(path)).rejects.toThrow(/managed by Clara/)
			await expect(files.openWorkspaceReadStream(path)).rejects.toThrow(/managed by Clara/)
		}
		await expect(files.inspectWorkspaceFile("../private.md")).rejects.toThrow(/may not contain/)
	})
})

it("observes the native editor's complete create, update, rename and delete results", async () => {
	const { root, files, users } = await filesRoot()
	const { domainAPI } = await import("../../../server/test-domain-api")
	await users.runWithUserContext("user-1", async () => {
		await domainAPI("POST", "/api/files", { action: "file", path: "notes/one.txt", content: "first" })
		await expect(
			domainAPI("POST", "/api/files", { action: "file", path: "notes/one.txt", content: "collision" }),
		).rejects.toMatchObject({ status: 400 })
		await domainAPI("PUT", "/api/files/content", { path: "notes/one.txt", content: "updated" })
		await domainAPI("POST", "/api/files", { action: "rename", path: "notes/one.txt", nextPath: "notes/two.txt" })
		await expect(files.inspectWorkspaceFile("notes/two.txt")).resolves.toMatchObject({
			filename: "two.txt",
			sizeBytes: 7,
		})
		expect(readFileSync(join(root, "notes/two.txt"), "utf8")).toBe("updated")
		await expect(domainAPI("POST", "/api/files", { action: "delete", path: "notes/two.txt" })).resolves.toEqual({
			path: "notes/two.txt",
		})
		await expect(files.inspectWorkspaceFile("notes/two.txt")).rejects.toThrow()
	})
})
