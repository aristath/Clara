import { mkdtemp, readFile, rm, stat } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it, vi } from "vitest"

it("executes all five tools through Go with isolated authenticated user roots", async () => {
	const directory = await mkdtemp(join(tmpdir(), "clara-scratchpad-tools-"))
	vi.resetModules()
	vi.doMock("../core/paths.ts", async () => ({
		...(await vi.importActual<typeof import("../core/paths.ts")>("../core/paths.ts")),
		CLARA_DIR: directory,
		USERS_DIR: join(directory, "users"),
		SHARED_DIR: join(directory, "shared"),
	}))
	try {
		const { scratchpadTools } = await import("./scratchpad.ts")
		const { runWithUserContext } = await import("../core/users.ts")
		const run = async (user: string, name: string, args: Record<string, unknown>) => {
			const tool = scratchpadTools.find((t) => t.name === name)
			if (!tool) throw new Error("Missing tool " + name)
			const reply = await runWithUserContext(user, () => tool.execute(args))
			if (typeof reply === "string") throw new Error("Expected structured result")
			expect(reply.ok).toBe(true)
			return reply
		}
		const text = "α🐶"
		const saved = await run("Alpha User", "scratchpad_write", { path: "nested/note.txt", content: text })
		expect(saved.data).toMatchObject({
			path: join(directory, "scratchpad/alpha-user/nested/note.txt"),
			bytes: Buffer.byteLength(text),
			mode: "overwrite",
		})
		await run("Alpha User", "scratchpad_write", { path: "nested/note.txt", content: "+", mode: "append" })
		const read = await run("Alpha User", "scratchpad_read", { path: "nested/note.txt" })
		expect(read.text).toBe(text + "+")
		expect(read.data).toMatchObject({ bytes: Buffer.byteLength(text + "+"), truncated: false })
		const data = { zero: 0, flag: false, none: null, rows: ["α🐶", 0, false, null] }
		await run("Alpha User", "scratchpad_json_write", { path: "state.json", value: data })
		expect((await run("Alpha User", "scratchpad_json_read", { path: "state.json" })).data).toMatchObject({
			path: "state.json",
			value: data,
		})
		const listed = await run("Alpha User", "scratchpad_list", { recursive: true })
		expect(listed.data).toMatchObject({ root: join(directory, "scratchpad/alpha-user") })
		expect((listed.data?.entries as { path: string }[]).map((x) => x.path)).toEqual([
			"nested",
			"nested/note.txt",
			"state.json",
		])
		const expected = JSON.stringify(data, null, 2) + "\n"
		expect(await readFile(join(directory, "scratchpad/alpha-user/state.json"), "utf8")).toBe(expected)
		const entry = (listed.data?.entries as { path: string; updated_at?: string }[]).find(
			(x) => x.path === "state.json",
		)
		expect(entry?.updated_at).toBe(
			(await stat(join(directory, "scratchpad/alpha-user/state.json"))).mtime.toISOString(),
		)
		expect((await run("Beta", "scratchpad_list", {})).data?.entries).toEqual([])
		expect((await run("Beta", "scratchpad_json_read", { path: "state.json" })).data?.value).toBeNull()
		await run("Beta", "scratchpad_write", { path: "nested/note.txt", content: "beta" })
		expect((await run("Alpha User", "scratchpad_read", { path: "nested/note.txt" })).text).toBe(text + "+")
		await expect(run("Alpha User", "scratchpad_read", { path: "../beta/nested/note.txt" })).rejects.toThrow(
			/may not contain/,
		)
		expect((await run("Beta", "scratchpad_read", { path: "nested/note.txt" })).text).toBe("beta")
	} finally {
		vi.doUnmock("../core/paths.ts")
		vi.resetModules()
		await rm(directory, { recursive: true, force: true })
	}
})
