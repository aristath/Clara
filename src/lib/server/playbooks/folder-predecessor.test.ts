import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"
import * as files from "./folder-files"
interface Fixture {
	rows: { op: keyof typeof files; args: unknown[]; result: unknown }[]
	files: Record<string, string>
}

it("matches Node's UTF-8 encoding and decoding at the file boundary", () => {
	const root = mkdtempSync(join(tmpdir(), "clara-folder-text-"))
	const options = { corePlaybookDir: join(root, "core"), userPlaybookDir: join(root, "user") }
	const core = join(options.corePlaybookDir, "demo")
	try {
		mkdirSync(core, { recursive: true })
		writeFileSync(join(core, "playbook.js"), "// noop\n")
		for (const input of ["lone-high:\ud800", "lone-low:\udfff", "βασιλικός 🌿 é \ufeff\0\r\n"]) {
			files.writeFolderPlaybookFile("demo", "prompt.md", input, options)
			const expected = Buffer.from(input, "utf8")
			expect(readFileSync(join(options.userPlaybookDir, "demo", "prompt.md"))).toEqual(expected)
			expect(files.readFolderPlaybookFile("demo", "prompt.md", options).content).toBe(expected.toString("utf8"))
		}
		const path = join(options.userPlaybookDir, "demo", "prompt.md")
		for (const bytes of [
			[0xed, 0xa0, 0x80],
			[0xe2, 0x82],
			[0xff, 0xff],
		]) {
			writeFileSync(path, Buffer.from(bytes))
			expect(files.readFolderPlaybookFile("demo", "prompt.md", options).content).toBe(readFileSync(path, "utf8"))
		}
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})

it("matches the predecessor's folder operations and exact final file bytes", () => {
	const fixture = JSON.parse(
		readFileSync("packages/playbook-runtime/testdata/definitions-predecessor.json", "utf8"),
	) as Fixture
	const root = mkdtempSync(join(tmpdir(), "clara-folder-predecessor-"))
	const options = { corePlaybookDir: join(root, "core"), userPlaybookDir: join(root, "user") }
	const core = join(options.corePlaybookDir, "demo")
	try {
		mkdirSync(core, { recursive: true })
		mkdirSync(options.userPlaybookDir)
		writeFileSync(join(core, "playbook.js"), 'await run("prompt.md");\n')
		writeFileSync(join(core, "prompt.md"), "Remember the basil.\n")
		writeFileSync(
			join(core, "playbook.json"),
			JSON.stringify(
				{
					name: "Demo",
					custom: { keep: [1, 2] },
					runAs: "caller",
					verbatimInputs: ["prompt", "prompt"],
					schedulePolicy: { staleAfterSeconds: 3.9, priority: -1.5, runWhen: "idle" },
					enabled: false,
				},
				null,
				2,
			),
		)
		for (const row of fixture.rows) {
			let result: unknown
			try {
				const call = files[row.op] as (...args: unknown[]) => unknown
				result = { value: call(...row.args, options) ?? null }
			} catch (error) {
				result = { error: (error as Error).message }
			}
			const normalized: unknown = JSON.parse(JSON.stringify(result).replaceAll(root, "ROOT"))
			expect(normalized, row.op).toEqual(row.result)
		}
		const final: Record<string, string> = {}
		for (const name of readdirSync(join(options.userPlaybookDir, "demo")))
			final[name] = readFileSync(join(options.userPlaybookDir, "demo", name), "utf8")
		expect(final).toEqual(fixture.files)
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})
