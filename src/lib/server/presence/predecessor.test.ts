import { createHash } from "node:crypto"
import {
	mkdtempSync,
	mkdirSync,
	writeFileSync,
	readFileSync,
	readdirSync,
	rmSync,
	lstatSync,
	symlinkSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"
import { decodeGoValues } from "../core/go-values.ts"
import { PresenceStore } from "./store.ts"
import { presenceQueryAsync } from "./engine.ts"

interface Case {
	op: string
	args: unknown[]
	value?: unknown
	error?: { name: string; code?: string; message?: string }
}
it("matches actual TypeScript predecessor results and complete final Markdown files", async () => {
	const fixture = decodeGoValues(
		JSON.parse(readFileSync("packages/identity/testdata/presence-predecessor.json", "utf8")),
	) as { cases: Case[]; files: unknown[] }
	const root = mkdtempSync(join(tmpdir(), "clara-presence-parity-")),
		store = new PresenceStore(join(root, "presence"))
	try {
		for (const [index, c] of fixture.cases.entries()) {
			let value: unknown, error: unknown
			try {
				if (c.op === "room")
					value = await presenceQueryAsync("context", { directory: store.directory, limit: c.args[0] })
				else if (c.op === "seed") {
					const [invocation, at, text] = c.args as string[]
					const id = createHash("sha256").update(invocation).digest("hex")
					writeFileSync(
						join(store.directory, id + ".md"),
						`---\n${JSON.stringify({ id, created_at: at })}\n---\n${text}`,
					)
				} else if (c.op === "damage")
					writeFileSync(join(store.directory, String(c.args[0]) + ".md"), c.args[1] as string)
				else if (c.op === "directory") mkdirSync(join(store.directory, String(c.args[0]) + ".md"))
				else if (c.op === "symlink")
					symlinkSync(c.args[0] as string, join(store.directory, String(c.args[1]) + ".md"))
				else value = (store[c.op as keyof PresenceStore] as (...args: unknown[]) => unknown)(...c.args)
			} catch (e) {
				error = e
			}
			const label = `${index}: ${c.op} ${JSON.stringify(c.args)}`
			// The former unusable page crashed by dereferencing an empty page. Keep useful
			// history available using the ordinary default, rather than a TypeError.
			if (c.op === "list" && c.error?.name === "TypeError") {
				expect(error, label).toBeUndefined()
				expect(value, label).toEqual(store.list())
				continue
			}
			if (c.error) {
				expect(error, label).toBeInstanceOf(Error)
				const actual = error as NodeJS.ErrnoException
				expect(actual.name, label).toBe(c.error.name)
				if (c.error.code) expect(actual.code, label).toBe(c.error.code)
				else expect(actual.message, label).toBe(c.error.message)
			} else {
				expect(error, label).toBeUndefined()
				expect(value ?? null, label).toEqual(c.value)
			}
		}
		const files = readdirSync(store.directory)
			.sort()
			.map((name) => {
				const path = join(store.directory, name),
					info = lstatSync(path)
				return info.isFile()
					? { name, bytes: readFileSync(path).toString("base64"), mode: info.mode & 0o777 }
					: null
			})
			.filter(Boolean)
		expect(files).toEqual(fixture.files)
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})
