import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { it, expect } from "vitest"
import { normalizeContent } from "@clara/shared"
import { fixtureMessage, fixtureSession, testChatFiles } from "./file-test-support"
import { compactRecordPath, readCompactRecord, CONTEXT_SEGMENTS, compactContextMessages } from "./compact-view"
import { toPlanningWireMessages } from "./messages"

it("migrates old annotations with verified backups, preserves source bytes and summaries, and is idempotent", () => {
	const files = testChatFiles()
	fixtureSession(files, "chat")
	const id = fixtureMessage(files, "chat", "assistant", {
		parts: [
			{ type: "text", text: "<think>private</think>Full visible discussion." },
			{
				type: "tool_call",
				id: "sc1",
				name: "presence_write",
				args: { text: "Quietly content." },
				shortcode: {
					name: "presence",
					raw: "<presence>Quietly content.</presence>",
					revision: "v1",
					notes: [],
				},
			},
			{ type: "tool_result", id: "sc1", name: "presence_write", result: "Saved." },
		],
	})
	const message = files.messages("chat")[0]
	const record = {
		version: 3,
		messageId: id,
		source: createHash("sha256")
			.update(JSON.stringify([3, message.role, normalizeContent(message.content)]))
			.digest("hex"),
		segments: [
			{ type: "marker", text: "[REASONING COMPACTED]" },
			{ type: "text", text: "Good discussion." },
			{ type: "marker", text: '[SHORTCODE <presence>; call_id="sc1"]' },
			{ type: "marker", text: '[<presence> ✓; call_id="sc1"]' },
		],
		methods: ["subconcious"],
		createdAt: 1,
		recipe: "unchanged",
	}
	const root = mkdtempSync(join(tmpdir(), "clara-runtime-migration-")),
		backup = join(root, "backup"),
		data = join(root, "data"),
		directory = join(data, "users", "user-1", "chats")
	try {
		mkdirSync(directory, { recursive: true })
		cpSync(files.path("chat"), join(directory, "chat.md"))
		mkdirSync(join(data, "shortcodes"))
		const recipe = {
			usage: "Custom instructions. <remember> ✓ means saved; pending means unfinished; failed means it was not confirmed saved.",
			custom: "preserved",
		}
		const recipeBytes = JSON.stringify(recipe)
		writeFileSync(join(data, "shortcodes/remember.json"), recipeBytes)

		const cache = compactRecordPath(directory, "chat", id)
		mkdirSync(resolve(cache, ".."), { recursive: true })
		writeFileSync(cache, JSON.stringify(record))
		const source = readFileSync(join(directory, "chat.md")),
			original = readFileSync(cache)
		const preview = readCompactRecord(directory, "chat", message)!
		expect(preview.version).toBe(4)
		expect(preview.segments.find((s) => s.type === "text")?.text).toBe("Good discussion.")
		expect(readFileSync(cache)).toEqual(original)
		const run = (...args: string[]): unknown =>
			JSON.parse(
				execFileSync(
					process.execPath,
					["--experimental-transform-types", "scripts/migrate-runtime-context.mjs", data, ...args],
					{ cwd: process.cwd(), encoding: "utf8" },
				),
			)
		expect(run()).toMatchObject({ eligible: 2, apply: false })
		expect(run("--apply", backup)).toMatchObject({ migrated: 1, recipes: 1, source_chats_unchanged: true })
		expect(readFileSync(join(backup, "users/user-1/chats/chat.md"))).toEqual(source)
		expect(readFileSync(join(backup, "users/user-1/chats/.compact/chat", `${id}.json`))).toEqual(original)
		expect(readFileSync(join(directory, "chat.md"))).toEqual(source)
		expect(JSON.parse(readFileSync(cache, "utf8"))).toEqual(preview)
		const updatedRecipe = JSON.parse(readFileSync(join(data, "shortcodes/remember.json"), "utf8")) as Record<
			string,
			unknown
		>
		expect(updatedRecipe.custom).toBe("preserved")
		expect(updatedRecipe.usage).toBe(
			"Custom instructions. A runtime receipt named remember with status completed means saved; pending means unfinished; failed means it was not confirmed saved.",
		)
		expect(readFileSync(join(backup, "shortcodes/remember.json"), "utf8")).toBe(recipeBytes)
		expect(
			readFileSync(
				join(
					data,
					"shortcodes/.history/remember",
					createHash("sha256").update(recipeBytes).digest("hex") + ".json",
				),
				"utf8",
			),
		).toBe(recipeBytes)

		expect(run()).toMatchObject({ current: 1, eligible: 0 })
		const selected = compactContextMessages([message], directory, "chat", 0)[0]
		expect(selected[CONTEXT_SEGMENTS]).toEqual(preview.segments)
		const wire = toPlanningWireMessages(selected, { sessionId: "chat" })
		expect(wire.filter((m) => m.role === "assistant")).toEqual([{ role: "assistant", content: "Good discussion." }])
		const runtime = wire
			.filter((m) => m.role === "system")
			.map((m) => (typeof m.content === "string" ? m.content : ""))
			.join("\n")
		expect(runtime).not.toContain("<presence>")
		expect(runtime).toContain("Quietly content.")
		expect(runtime).toContain('"status":"completed"')
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})
