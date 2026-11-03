import {
	lstatSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	readlinkSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it, vi } from "vitest"

it("preserves the TypeScript identity results and complete revision files", async () => {
	const fixture = JSON.parse(readFileSync("packages/identity/testdata/predecessor.json", "utf8")) as {
		operations: { name: string; args: unknown[]; user: string; expected: unknown }[]
		files: { path: string; data?: string; link?: string; mode?: number }[]
	}
	// Freeze the seed input with the captured replay; the product seed evolves separately.
	const seeded = fixture.operations.find((op) => op.name === "saveIdentity" && op.args[3] === "new-person")!
	const seededResult = seeded.expected as { value: { soulDefinition: { modules: Record<string, string> } } }
	const seedRoot = mkdtempSync(join(tmpdir(), "clara-identity-captured-seed-"))
	const seedPath = join(seedRoot, "soul-seed.md")
	writeFileSync(seedPath, seededResult.value.soulDefinition.modules["SOUL-CORE-SUBCONSCIOUS.md"])
	vi.doMock("./identity-engine.ts", async (original) => {
		const actual = await original<typeof import("./identity-engine.ts")>()
		return {
			...actual,
			identityMutation: (...args: Parameters<typeof actual.identityMutation>) => {
				if (args[0] === "seed") args[1] = { ...args[1], seedPath }
				return actual.identityMutation(...args)
			},
		}
	})

	const root = mkdtempSync(join(tmpdir(), "clara-identity-parity-"))
	vi.spyOn(Date, "now").mockReturnValue(1720000000000)
	vi.spyOn(console, "warn").mockImplementation(() => undefined)
	vi.doMock("./paths.ts", () => ({
		USERS_DIR: join(root, "users"),
		CLARA_DIR: root,
		SHARED_DIR: join(root, "shared"),
		CLARA_SCOPE_ID: "clara",
	}))
	const normalize = (value: unknown) =>
		JSON.parse(
			JSON.stringify(value, (_key, v: unknown) => (typeof v === "string" ? v.replaceAll(root, "<root>") : v)),
		) as unknown
	try {
		vi.resetModules()
		const identity = await import("./identity")
		const { runWithUserContext } = await import("./users")
		for (const op of fixture.operations) {
			let actual: unknown
			await runWithUserContext(op.user, async () => {
				try {
					let result: unknown
					if (op.name === "corrupt") writeFileSync(join(root, op.args[0] as string), "damaged")
					else if (op.name === "link")
						symlinkSync(join(root, op.args[0] as string), join(root, op.args[1] as string))
					else {
						const fn = (identity as unknown as Record<string, (...args: unknown[]) => unknown>)[op.name]
						result = await fn(
							...op.args.map((v) => (typeof v === "string" ? v.replaceAll("<root>", root) : v)),
						)
					}
					actual = { value: normalize(result ?? null) }
				} catch (error) {
					const e = error as Error & { code?: string; status?: number }
					actual = {
						error: e.code
							? { code: e.code }
							: { message: e.message, ...(e.status ? { status: e.status } : {}) },
					}
				}
			})
			expect(actual, `${op.name} ${JSON.stringify(op.args)}`).toEqual(op.expected)
		}
		const files = readdirSync(root, { recursive: true })
			.map(String)
			.sort()
			.flatMap((path) => {
				const absolute = join(root, path),
					info = lstatSync(absolute)
				if (info.isDirectory()) return []
				return [
					{
						path,
						...(info.isSymbolicLink()
							? { link: normalize(readlinkSync(absolute)) }
							: { data: readFileSync(absolute).toString("base64"), mode: info.mode & 0o777 }),
					},
				]
			})
		expect(files).toEqual(fixture.files)
	} finally {
		vi.restoreAllMocks()
		vi.doUnmock("./paths.ts")
		vi.doUnmock("./identity-engine.ts")
		vi.resetModules()
		rmSync(root, { recursive: true, force: true })
		rmSync(seedRoot, { recursive: true, force: true })
	}
})
