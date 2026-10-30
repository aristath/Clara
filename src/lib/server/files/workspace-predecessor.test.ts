import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	readlinkSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { expect, it, vi } from "vitest"

it("preserves the original workspace API results, stream behavior, and filesystem effects", async () => {
	const fixture = JSON.parse(readFileSync("packages/workspace-files/testdata/predecessor.json", "utf8")) as {
		files: Record<string, string>
		links: Record<string, string>
		operations: { name: string; args: unknown[]; user?: string; expected: unknown }[]
		finalFiles: { path: string; data?: string; mode?: number; link?: string }[]
	}
	const root = mkdtempSync(join(tmpdir(), "clara-workspace-parity-"))
	const outside = mkdtempSync(join(tmpdir(), "clara-workspace-outside-"))
	const normalize = (value: unknown) =>
		JSON.parse(
			JSON.stringify(value, (key, v: unknown) =>
				key === "updatedAt"
					? "<timestamp>"
					: typeof v === "string"
						? v.replaceAll(root, "<root>").replaceAll(outside, "<outside>")
						: v,
			),
		) as unknown
	vi.doMock("../core/paths.ts", () => ({
		CLARA_DIR: root,
		USERS_DIR: join(root, "users"),
		SHARED_DIR: join(root, "shared"),
	}))
	try {
		for (const [path, data] of Object.entries(fixture.files)) {
			mkdirSync(dirname(join(root, path)), { recursive: true })
			writeFileSync(join(root, path), Buffer.from(data, "base64"))
		}
		writeFileSync(join(outside, "secret.txt"), "outside")
		for (const [path, to] of Object.entries(fixture.links))
			symlinkSync(
				to.startsWith("<outside>") ? to.replace("<outside>", outside) : join(root, to),
				join(root, path),
			)
		const files = await import("./workspace")
		const { runWithUserContext } = await import("../core/users")
		for (const op of fixture.operations) {
			let actual: unknown
			await runWithUserContext(op.user ?? "user-1", async () => {
				try {
					let args = op.args
					if (op.name.includes("Binary"))
						args = [args[0], Buffer.from((args[1] as { base64: string }).base64, "base64")]
					if (op.name === "createWorkspaceStreamFile") {
						const input = args[1] as { chunks: string[]; error?: string }
						args = [
							args[0],
							(async function* () {
								await Promise.resolve()
								for (const chunk of input.chunks) yield Buffer.from(chunk)
								if (input.error) throw new Error(input.error)
							})(),
						]
					}
					const fn = (files as unknown as Record<string, (...args: unknown[]) => unknown>)[op.name]
					let value = await fn(...args)
					if (op.name === "openWorkspaceReadStream") {
						const { stream, ...metadata } = value as Awaited<
							ReturnType<typeof files.openWorkspaceReadStream>
						>
						const chunks: Buffer[] = []
						for await (const chunk of stream) chunks.push(chunk as Buffer)
						value = { ...metadata, data: Buffer.concat(chunks).toString("base64") }
					}
					actual = { value: normalize(value) }
				} catch (error) {
					const err = error as Error & { code?: string }
					actual = { error: err.code ? { code: err.code } : { message: err.message } }
				}
			})
			expect(actual, `${op.name} ${JSON.stringify(op.args)}`).toEqual(op.expected)
		}
		const finalFiles = readdirSync(root, { recursive: true })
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
		expect(finalFiles).toEqual(
			fixture.finalFiles.map((file) =>
				file.mode === undefined ? file : { ...file, mode: 0o666 & ~process.umask() },
			),
		)
		expect(readFileSync(join(outside, "secret.txt"), "utf8")).toBe("outside")
		expect(existsSync(join(root, "new/interrupted.txt"))).toBe(false)
	} finally {
		vi.doUnmock("../core/paths.ts")
		vi.resetModules()
		rmSync(root, { recursive: true, force: true })
		rmSync(outside, { recursive: true, force: true })
	}
})
