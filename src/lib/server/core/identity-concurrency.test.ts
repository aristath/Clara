import { afterEach, expect, it, vi } from "vitest"
import { chmodSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

let root: string
async function setup() {
	root = mkdtempSync(join(tmpdir(), "clara-identity-concurrency-"))
	vi.resetModules()
	vi.doMock("./paths.ts", () => ({
		USERS_DIR: join(root, "users"),
		CLARA_DIR: root,
		SHARED_DIR: join(root, "shared"),
		CLARA_SCOPE_ID: "clara",
	}))
	const identity = await import("./identity-test-support")
	const edit = async (body: unknown) => Response.json(await identity.domainAPI("PUT", "/api/identity", body))
	await identity.saveIdentity("soul", "original soul", 0)
	await identity.saveIdentity("user", "original user", 0)
	return { identity, edit }
}
afterEach(() => {
	vi.restoreAllMocks()
	vi.doUnmock("./paths.ts")
	vi.resetModules()
	if (root) rmSync(root, { recursive: true, force: true })
})

it.skipIf(process.getuid?.() === 0).each(["editor", "tool", "restore", "private"] as const)(
	"keeps a combined save together with respect to a concurrent %s write",
	async (writer) => {
		const { identity, edit } = await setup()
		const userDirectory = identity.identityDirectory("user")
		chmodSync(userDirectory, 0o500)
		const combined = edit({ soul: "paired soul", user: "paired user", expectedVersions: { soul: 1, user: 1 } })
		await vi.waitFor(() => expect(identity.getIdentity("soul")).toBe("paired soul"))
		const other = (
			writer === "editor"
				? edit({ user: "other edit", expectedVersions: { user: 1 } })
				: writer === "restore"
					? identity.restoreIdentity("user", 1, 1)
					: writer === "private"
						? identity.saveIdentity("soul", "other edit", 1, "clara")
						: identity.saveIdentity("user", "other edit", 1)
		).then(
			(value) => ({ value }),
			(error: unknown) => ({ status: (error as { status?: number }).status }),
		)
		try {
			expect(identity.getIdentity("soul")).toBe("paired soul")
			expect(identity.getIdentity("user")).toBe("original user")
			// A retained edit blocks only writes for its own identity owner.
			expect((await identity.saveIdentity("user", "healthy", 0, "other-profile")).version).toBe(1)
		} finally {
			chmodSync(userDirectory, 0o700)
		}
		expect(await (await combined).json()).toEqual({ ok: true, versions: { soul: 2, user: 2 } })
		expect(await other).toEqual({ status: 409 })
		expect(identity.getIdentity("user")).toBe("paired user")
		expect(identity.listIdentityVersions("soul")).toHaveLength(2)
		// A conflict must not poison the next queued edit.
		expect((await identity.saveIdentity("user", "next edit", 2)).version).toBe(3)
	},
)

it("prepares both drafts before publishing either, including a stale second draft", async () => {
	const { identity, edit } = await setup()
	await identity.saveIdentity("user", "newer user", 1)
	await expect(
		edit({ soul: "paired soul", user: "paired user", expectedVersions: { soul: 1, user: 1 } }),
	).rejects.toMatchObject({ status: 409 })
	expect(identity.getIdentity("soul")).toBe("original soul")
	expect(identity.listIdentityVersions("soul")).toHaveLength(1)
	expect(identity.getIdentity("user")).toBe("newer user")
})

it.each([238, 255])("saves a filesystem-valid module filename of %i bytes", async (length) => {
	const { identity, edit } = await setup()
	const definition = identity.readIdentity("soul")!.soulDefinition!
	const name = `SOUL-${"A".repeat(length - 8)}.md`
	definition.modules[name] = "long filename, complete module"
	definition.compositions.chat.push(name)
	const response = await edit({ soul: definition, expectedVersions: { soul: 1 } })
	expect(await response.json()).toEqual({ ok: true, versions: { soul: 2 } })
	expect(identity.readIdentity("soul")!.soulDefinition!.modules[name]).toBe("long filename, complete module")
})

it("reports an unwriteable module name, releases queued edits, and accepts the corrected draft", async () => {
	const { identity, edit } = await setup()
	const definition = identity.readIdentity("soul")!.soulDefinition!
	const name = `SOUL-${"B".repeat(300)}.md`
	definition.modules[name] = "retained draft text"
	definition.compositions.chat.push(name)
	const failed = edit({ soul: definition, expectedVersions: { soul: 1 } }).catch(
		(error: unknown) => error as Error & { status?: number; code?: string; body?: { message: string } },
	)
	const queued = identity.saveIdentity("user", "healthy queued edit", 1)
	const failure = await failed
	expect(failure).toMatchObject({ status: 400 })
	const { responseFromThrown } = await import("../../../server/route-adapter")
	const response = responseFromThrown(failure, true)
	expect(response.status).toBe(400)
	const body = (await response.json()) as { message: string }
	expect(body.message).toContain("Correct the filename or path")
	expect((await queued).version).toBe(2)
	expect(identity.getIdentity("user")).toBe("healthy queued edit")
	expect(identity.listIdentityVersions("soul")).toHaveLength(1)
	expect(definition.modules[name]).toBe("retained draft text")
	definition.modules["SOUL-CORRECTED.md"] = definition.modules[name]
	delete definition.modules[name]
	definition.compositions.chat = definition.compositions.chat.map((module) =>
		module === name ? "SOUL-CORRECTED.md" : module,
	)
	expect((await edit({ soul: definition, expectedVersions: { soul: 1 } })).ok).toBe(true)
	expect(identity.readIdentity("soul")!.soulDefinition!.modules["SOUL-CORRECTED.md"]).toBe("retained draft text")
})
