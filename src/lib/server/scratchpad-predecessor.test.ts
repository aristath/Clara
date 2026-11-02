import { expect, it } from "vitest"
import {
	mkdtemp,
	mkdir,
	writeFile,
	readFile,
	readdir,
	lstat,
	readlink,
	symlink,
	link,
	chmod,
	rm,
} from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { decodeGoValues } from "./core/go-values.ts"
import {
	readScratchpadFile,
	writeScratchpadFile,
	readScratchpadJson,
	writeScratchpadJson,
	listScratchpad,
	resolveScratchpadPath,
	type ScratchpadWriteMode,
} from "./scratchpad.ts"

interface Case {
	op: string
	args: unknown[]
	missing: number[]
	undefined?: boolean
	value?: unknown
	error?: { name: string; code?: string; message?: string }
}
it("preserves captured TypeScript results and final files through the production scratchpad adapters", async () => {
	const fixture = decodeGoValues(
		JSON.parse(await readFile("packages/workspace-files/testdata/scratchpad-predecessor.json", "utf8")),
	) as { cases: Case[]; files: unknown[] }
	const root = await mkdtemp(join(tmpdir(), "clara-scratchpad-predecessor-"))
	function normalize(v: unknown, key = ""): unknown {
		if (key === "updated_at") return "<TIME>"
		if (typeof v === "string") return v.replaceAll(root, "<ROOT>")
		if (Array.isArray(v)) return v.map((x) => normalize(x))
		if (v && typeof v === "object")
			return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, normalize(x, k)]))
		return v
	}
	try {
		for (const [index, c] of fixture.cases.entries()) {
			const a = structuredClone(c.args)
			for (const i of c.missing) a[i] = undefined
			const path = a[0] as string
			let value: unknown, failure: unknown
			try {
				switch (c.op) {
					case "path":
						value = resolveScratchpadPath(path, root)
						break
					case "read":
						value = await readScratchpadFile(path, { root, ...(a[1] as { maxBytes?: number }) })
						break
					case "write":
						value = await writeScratchpadFile(path, a[1] as string, {
							root,
							...(a[2] as { mode?: ScratchpadWriteMode }),
						})
						break
					case "read-json":
						value = await readScratchpadJson(path, { root })
						break
					case "write-json":
						value = await writeScratchpadJson(path, a[1], { root })
						break
					case "list":
						value = await listScratchpad(path, {
							root,
							...(a[1] as { recursive?: boolean; limit?: number }),
						})
						break
					case "seed":
						await writeFile(join(root, path), Buffer.from(a[1] as string, "base64"))
						break
					case "mkdir":
						await mkdir(join(root, path), { recursive: true })
						break
					case "symlink":
						await symlink(path, join(root, a[1] as string))
						break
					case "hardlink":
						await link(join(root, path), join(root, a[1] as string))
						break
					case "chmod":
						await chmod(join(root, path), a[1] as number)
						break
					default:
						throw new Error(c.op)
				}
			} catch (error) {
				failure = error
			}
			const label = `${index} ${c.op} ${JSON.stringify(a)}`
			if (c.error) {
				expect(failure, label).toBeInstanceOf(Error)
				const e = failure as NodeJS.ErrnoException
				expect(e.name, label).toBe(c.error.name)
				if (c.error.code) expect(e.code, label).toBe(c.error.code)
				else expect(normalize(e.message), label).toBe(c.error.message)
			} else {
				expect(failure, label).toBeUndefined()
				expect(normalize(value), label).toEqual(c.undefined ? undefined : c.value)
			}
		}
		async function snapshot(dir: string): Promise<unknown[]> {
			const rows: unknown[] = []
			for (const name of (await readdir(dir)).sort()) {
				const path = join(dir, name),
					info = await lstat(path),
					relative = path.slice(root.length + 1)
				if (info.isSymbolicLink()) rows.push({ path: relative, link: await readlink(path) })
				else if (info.isDirectory()) rows.push(...(await snapshot(path)))
				else
					rows.push({
						path: relative,
						bytes: (await readFile(path)).toString("base64"),
						mode: info.mode & 0o777,
					})
			}
			return rows
		}
		expect(await snapshot(root)).toEqual(fixture.files)
	} finally {
		await rm(root, { recursive: true, force: true })
	}
})
