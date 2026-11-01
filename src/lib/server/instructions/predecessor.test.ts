import { afterEach, expect, it, vi } from "vitest"
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	lstatSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"

let root: string
function fixtureRoot() {
	root = mkdtempSync(join(tmpdir(), "clara-instructions-parity-"))
	mkdirSync(join(root, ".bin"))
	mkdirSync(join(root, "scripts"))
	symlinkSync(resolve(".bin/instructions"), join(root, ".bin", "instructions"))
	symlinkSync(resolve("scripts/go-store-worker.mjs"), join(root, "scripts", "go-store-worker.mjs"))
	vi.resetModules()
	vi.doMock("../core/app-root", () => ({ appRoot: () => root }))
	vi.doMock("../core/overlay", async (original) => ({
		...(await original<typeof import("../core/overlay")>()),
		OVERLAY_DIR: join(root, "overlay"),
	}))
	return root
}
afterEach(() => {
	vi.doUnmock("../core/app-root")
	vi.doUnmock("../core/overlay")
	vi.resetModules()
	if (root) rmSync(root, { recursive: true, force: true })
})
it("matches the original TypeScript calls and files, with the explicit empty-description repair", async () => {
	const fixture = JSON.parse(readFileSync("packages/instructions/testdata/predecessor.json", "utf8")) as {
		initial: Record<string, string>
		operations: {
			name: string
			args: unknown[]
			expected: { value?: unknown; error?: { message: string; code?: string } }
		}[]
		files: { path: string; data: string; mode: number }[]
	}
	fixtureRoot()
	for (const [path, text] of Object.entries(fixture.initial)) {
		mkdirSync(dirname(join(root, path)), { recursive: true })
		writeFileSync(join(root, path), text)
	}
	const api = { ...(await import("./skills")), ...(await import("./agents")) } as Record<
		string,
		(...args: unknown[]) => unknown
	>
	const normalize = (value: unknown): unknown =>
		JSON.parse(
			JSON.stringify(value, (_key, v: unknown) => (typeof v === "string" ? v.replaceAll(root, "<root>") : v)),
		) as unknown
	for (const [index, op] of fixture.operations.entries()) {
		let actual: unknown
		try {
			actual = { value: normalize((await api[op.name](...op.args)) ?? null) }
		} catch (error) {
			const err = error as Error & { code?: string }
			actual = { error: normalize({ message: err.message, ...(err.code ? { code: err.code } : {}) }) }
		}
		// The predecessor wrote empty description as a list, then rejected its
		// own saved file and every later listing. Empty text now round-trips.
		if ([36, 37, 46, 47].includes(index)) {
			expect(actual, `${index} ${op.name}`).not.toHaveProperty("error")
			if (index === 36 || index === 37)
				expect(actual).toMatchObject({
					value: {
						id: "empty",
						name: "empty",
						description: "",
						content: "\n\n",
						disabled: true,
						source: "overlay",
					},
				})
			else {
				const values = (actual as { value: { id: string; disabled?: boolean }[] }).value
				expect(values.map((v) => v.id)).toEqual(
					index === 46 ? ["core", "disabled", "empty", "other"] : ["core", "child", "other"],
				)
			}
		} else expect(actual, `${index} ${op.name} ${JSON.stringify(op.args)}`).toEqual(op.expected)
	}
	const files = readdirSync(root, { recursive: true })
		.map(String)
		.sort()
		.filter(
			(path) => (path.startsWith("data/") || path.startsWith("overlay/")) && lstatSync(join(root, path)).isFile(),
		)
		.map((path) => ({
			path,
			data: readFileSync(join(root, path)).toString("base64"),
			mode: lstatSync(join(root, path)).mode & 0o777,
		}))
	const expected = fixture.files.map((file) =>
		file.path === "overlay/skills/empty/SKILL.md"
			? {
					...file,
					data: Buffer.from(
						Buffer.from(file.data, "base64").toString().replace("description: \n", 'description: ""\n'),
					).toString("base64"),
				}
			: file,
	)
	expect(files).toEqual(expected)
})
