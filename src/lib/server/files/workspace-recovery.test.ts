import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"
import { linkSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it, vi } from "vitest"

const roots: string[] = []
function nativePids(): number[] {
	try {
		return execFileSync("pgrep", ["-P", String(process.pid), "-x", "workspace-files"], { encoding: "utf8" })
			.trim()
			.split(/\s+/)
			.map(Number)
	} catch {
		return []
	}
}
afterEach(() => {
	vi.restoreAllMocks()
	for (const pid of nativePids()) {
		try {
			process.kill(pid, "SIGKILL")
		} catch {
			/* already exited */
		}
	}
	vi.doUnmock("../core/paths.ts")
	vi.resetModules()
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

for (const mode of ["binary", "create-text", "write-text", "stream"]) {
	it(`recovers ${mode} after repeated native-worker exits and lost replies`, async () => {
		const op = mode === "stream" ? "publish-stream" : "entry"
		const root = mkdtempSync(join(tmpdir(), "clara-workspace-recovery-"))
		roots.push(root)
		vi.doMock("../core/paths.ts", () => ({
			CLARA_DIR: root,
			USERS_DIR: join(root, "users"),
			SHARED_DIR: join(root, "shared"),
		}))
		const files = await import("./workspace")
		const { workspaceQuery } = await import("./workspace-engine")
		const original = workspaceQuery.async
		const interruptedPids: number[] = []
		const inodes: number[] = []
		const content = "complete Ελληνικά 🌿"
		if (mode === "write-text") {
			writeFileSync(join(root, "upload.txt"), "original")
			linkSync(join(root, "upload.txt"), join(root, "alias.txt"))
			inodes.push(statSync(join(root, "upload.txt")).ino)
		}
		let interruptions = 2
		vi.spyOn(workspaceQuery, "async").mockImplementation(async (request) => {
			const value = await original(request)
			if (request.op === op && interruptions > 0) {
				interruptions--
				inodes.push(statSync(join(root, "upload.txt")).ino)
				const [pid] = nativePids()
				expect(pid).toBeGreaterThan(0)
				interruptedPids.push(pid)
				process.kill(pid, "SIGKILL")
				await vi.waitFor(() => expect(nativePids()).not.toContain(pid))
				// The native work completed, but its reply was lost at the transport boundary.
				throw new Error("Native worker exited before its reply was delivered")
			}
			return value
		})
		const saved = await (mode === "binary"
			? files.createWorkspaceBinaryFile("upload.txt", Buffer.from(content))
			: mode === "create-text"
				? files.createWorkspaceTextFile("upload.txt", content)
				: mode === "write-text"
					? files.writeWorkspaceTextFile("upload.txt", content)
					: files.createWorkspaceStreamFile(
							"upload.txt",
							(async function* () {
								await Promise.resolve()
								yield Buffer.from("complete ")
								yield Buffer.from("Ελληνικά 🌿")
							})(),
						))
		expect(saved).toMatchObject({ path: "upload.txt", sizeBytes: Buffer.byteLength(content) })
		expect(readFileSync(join(root, "upload.txt"), "utf8")).toBe(content)
		expect(new Set([...inodes, statSync(join(root, "upload.txt")).ino]).size).toBe(1)
		expect(new Set(interruptedPids).size).toBe(2)
		expect(readdirSync(root).sort()).toEqual(mode === "write-text" ? ["alias.txt", "upload.txt"] : ["upload.txt"])
		if (mode === "write-text") expect(readFileSync(join(root, "alias.txt"), "utf8")).toBe(content)
		await expect(files.createWorkspaceTextFile("upload.txt", "different text")).rejects.toMatchObject({
			code: "EEXIST",
		})
		await expect(
			files.createWorkspaceBinaryFile("upload.txt", Buffer.from("different upload")),
		).rejects.toMatchObject({ code: "EEXIST" })
	})
}

for (const mode of ["mkdir", "rename", "delete", "publish", "publish-overwrite"]) {
	it(`reconciles ${mode} after repeated lost replies and preserves replacement files`, async () => {
		const root = mkdtempSync(join(tmpdir(), "clara-mutation-recovery-"))
		roots.push(root)
		vi.doMock("../core/paths.ts", () => ({
			CLARA_DIR: root,
			USERS_DIR: join(root, "users"),
			SHARED_DIR: join(root, "shared"),
		}))
		const files = await import("./workspace"),
			{ workspaceQuery } = await import("./workspace-engine")
		const original = workspaceQuery.async,
			op = mode.startsWith("publish") ? "publish" : mode
		const stage = join(root, "stage.part"),
			source = join(root, "source.txt")
		writeFileSync(source, "original")
		writeFileSync(stage, "published")
		if (mode === "publish-overwrite") writeFileSync(join(root, "target.txt"), "before")
		let interruptions = 2
		vi.spyOn(workspaceQuery, "async").mockImplementation(async (request) => {
			const value = await original(request)
			if (request.op === op && interruptions > 0) {
				if (interruptions === 2) {
					if (mode === "rename" || mode === "delete") writeFileSync(source, "replacement")
					if (mode === "mkdir") writeFileSync(join(root, "created", "newer.txt"), "newer child")
				}
				interruptions--
				const [pid] = nativePids()
				expect(pid).toBeGreaterThan(0)
				process.kill(pid, "SIGKILL")
				await vi.waitFor(() => expect(nativePids()).not.toContain(pid))
				throw new Error("Native mutation reply lost")
			}
			return value
		})
		const value = await (mode === "mkdir"
			? files.createWorkspaceDirectory("created")
			: mode === "rename"
				? files.renameWorkspacePath("source.txt", "renamed.txt")
				: mode === "delete"
					? files.deleteWorkspacePath("source.txt")
					: files.publishWorkspaceStagedFile("target.txt", stage, {
							overwrite: mode === "publish-overwrite",
							sha256: createHash("sha256").update("published").digest("hex"),
						}))
		expect(interruptions).toBe(0)
		expect(value).toMatchObject({
			path:
				mode === "mkdir"
					? "created"
					: mode === "rename"
						? "renamed.txt"
						: mode === "delete"
							? "source.txt"
							: "target.txt",
		})
		if (mode === "mkdir") expect(readFileSync(join(root, "created", "newer.txt"), "utf8")).toBe("newer child")
		if (mode === "rename") expect(readFileSync(join(root, "renamed.txt"), "utf8")).toBe("original")
		if (mode === "rename" || mode === "delete") expect(readFileSync(source, "utf8")).toBe("replacement")
		if (mode.startsWith("publish")) expect(readFileSync(join(root, "target.txt"), "utf8")).toBe("published")
		expect(readdirSync(root).some((name) => name.startsWith("."))).toBe(false)
	})
}

it("reconnects before executing a prepared rename when the first worker exits", async () => {
	const root = mkdtempSync(join(tmpdir(), "clara-before-mutation-"))
	roots.push(root)
	writeFileSync(join(root, "source.txt"), "original")
	vi.doMock("../core/paths.ts", () => ({
		CLARA_DIR: root,
		USERS_DIR: join(root, "users"),
		SHARED_DIR: join(root, "shared"),
	}))
	const files = await import("./workspace"),
		{ workspaceQuery } = await import("./workspace-engine")
	const original = workspaceQuery.async
	let interrupted = false
	vi.spyOn(workspaceQuery, "async").mockImplementation(async (request) => {
		if (request.op === "rename" && !interrupted) {
			interrupted = true
			const [pid] = nativePids()
			process.kill(pid, "SIGKILL")
			await vi.waitFor(() => expect(nativePids()).not.toContain(pid))
			throw new Error("Worker exited before mutation")
		}
		return original(request)
	})
	await expect(files.renameWorkspacePath("source.txt", "renamed.txt")).resolves.toMatchObject({ path: "renamed.txt" })
	expect(readFileSync(join(root, "renamed.txt"), "utf8")).toBe("original")
})
