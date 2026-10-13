import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"

const tempDirs: string[] = []

afterEach(() => {
	vi.resetModules()
	vi.doUnmock("./paths.ts")
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function currentUserFromFreshProcess(env: Record<string, string>): string {
	return execFileSync(
		process.execPath,
		["-e", 'import("./src/lib/server/core/users.ts").then((m) => console.log(m.currentUserId()))'],
		{
			cwd: process.cwd(),
			env: { ...process.env, ...env },
			encoding: "utf8",
		},
	).trim()
}

describe("currentUserId defaults", () => {
	it("honors CLARA_USER_ID in standalone Node processes", () => {
		expect(currentUserFromFreshProcess({ CLARA_USER_ID: "User-2" })).toBe("user-2")
	})

	it("falls back to CLARA_DEFAULT_USER when no active shell user is supplied", () => {
		expect(
			currentUserFromFreshProcess({
				CLARA_USER_ID: "",
				CLARA_DEFAULT_USER: "User-2",
			}),
		).toBe("user-2")
	})
})

describe("loadProfiles", () => {
	it("keeps configured labels when a matching user directory exists", async () => {
		const root = mkdtempSync(join(tmpdir(), "clara-users-"))
		tempDirs.push(root)
		const sharedDir = join(root, "shared")
		const usersDir = join(root, "users")
		mkdirSync(sharedDir, { recursive: true })
		mkdirSync(join(usersDir, "user-1"), { recursive: true })
		writeFileSync(join(sharedDir, "users.json"), JSON.stringify({ users: [{ id: "user-1", label: "John Custom" }] }))
		vi.doMock("./paths.ts", () => ({
			CLARA_DIR: root,
			GLOBAL_PLAYBOOK_USER_ID: "clara",
			SHARED_DIR: sharedDir,
			USERS_DIR: usersDir,
		}))

		const { loadProfiles } = await import("./users")

		await expect(loadProfiles()).resolves.toContainEqual({ id: "user-1", label: "John Custom" })
	})

	it("never exposes the internal Clara scope as a login profile", async () => {
		const root = mkdtempSync(join(tmpdir(), "clara-users-"))
		tempDirs.push(root)
		const sharedDir = join(root, "shared")
		const usersDir = join(root, "users")
		mkdirSync(sharedDir, { recursive: true })
		mkdirSync(join(usersDir, "clara"), { recursive: true })
		writeFileSync(join(sharedDir, "users.json"), JSON.stringify({ users: [{ id: "clara", label: "Clara" }] }))
		vi.doMock("./paths.ts", () => ({
			CLARA_DIR: root,
			GLOBAL_PLAYBOOK_USER_ID: "clara",
			SHARED_DIR: sharedDir,
			USERS_DIR: usersDir,
		}))

		const { loadProfiles } = await import("./users")

		await expect(loadProfiles()).resolves.not.toContainEqual({ id: "clara", label: "Clara" })
	})

	it("rejects malformed configured user ids instead of inventing a fallback user", async () => {
		const root = mkdtempSync(join(tmpdir(), "clara-users-"))
		tempDirs.push(root)
		const sharedDir = join(root, "shared")
		mkdirSync(sharedDir, { recursive: true })
		writeFileSync(join(sharedDir, "users.json"), JSON.stringify({ users: [{ id: "", label: "Empty" }] }))
		vi.doMock("./paths.ts", () => ({
			CLARA_DIR: root,
			GLOBAL_PLAYBOOK_USER_ID: "clara",
			SHARED_DIR: sharedDir,
			USERS_DIR: join(root, "users"),
		}))

		const { loadProfiles } = await import("./users")

		await expect(loadProfiles()).rejects.toThrow(/users\.json users\[0\]\.id is required/)
	})

	it("rejects malformed configured user labels", async () => {
		const root = mkdtempSync(join(tmpdir(), "clara-users-"))
		tempDirs.push(root)
		const sharedDir = join(root, "shared")
		mkdirSync(sharedDir, { recursive: true })
		writeFileSync(join(sharedDir, "users.json"), JSON.stringify({ users: [{ id: "user-1", label: 42 }] }))
		vi.doMock("./paths.ts", () => ({
			CLARA_DIR: root,
			GLOBAL_PLAYBOOK_USER_ID: "clara",
			SHARED_DIR: sharedDir,
			USERS_DIR: join(root, "users"),
		}))

		const { loadProfiles } = await import("./users")

		await expect(loadProfiles()).rejects.toThrow(/users\.json users\[0\]\.label must be a string/)
	})
})
