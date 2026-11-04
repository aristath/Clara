import { expect, it, vi } from "vitest"
import { execFileSync } from "node:child_process"
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join, relative } from "node:path"
import { createHash } from "node:crypto"
import { chatStore } from "../chat/file-store"
import { userDataDir } from "../core/users"
import { fixtureSession, fixtureMessage } from "../chat/file-test-support"

const now = 1700000000123
const fixture = "packages/conversations/testdata/soul-reactions-predecessor.json"
const script = new URL("../../../../scripts/soul-reactions.mjs", import.meta.url).pathname
const clock = "data:text/javascript," + encodeURIComponent(`Date.now=()=>${now}`)

function run(args: string[], input?: string): unknown {
	try {
		const stdout = execFileSync(process.execPath, ["--import", clock, script, ...args], {
			env: { ...process.env, HOME: homedir() },
			input,
			encoding: "utf8",
		})
		return { value: JSON.parse(stdout) as unknown }
	} catch (error) {
		const failure = error as { status: number; stderr: Buffer | string }
		return { error: String(failure.stderr).trim(), status: failure.status }
	}
}
function files(root: string) {
	const values: Record<string, { mode: number; text: string }> = {}
	function visit(path: string) {
		if (!existsSync(path)) return
		for (const file of readdirSync(path, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
			const target = join(path, file.name)
			if (file.isDirectory()) visit(target)
			else if (file.isFile())
				values[relative(root, target)] = {
					mode: statSync(target).mode & 0o777,
					text: readFileSync(target, "utf8"),
				}
		}
	}
	visit(root)
	return values
}

it("matches the original reaction CLI outputs, errors, ordering and canonical files", () => {
	vi.useFakeTimers()
	vi.setSystemTime(now)
	const root = join(homedir(), ".clara", "users"),
		steps: unknown[] = []
	function step(label: string, args: string[], input?: string) {
		const result = run(args, input)
		steps.push({ label, args, input, result, files: files(root) })
		return (result as { value?: unknown }).value
	}
	try {
		for (const user of ["_ari", "dafni"]) {
			const store = chatStore(user)
			fixtureSession(store, "a-b", "First", now)
			fixtureSession(store, "a_b", "Second", now)
			for (let index = 1; index <= 14; index++) {
				const session = index <= 10 ? "a-b" : "a_b"
				const id = fixtureMessage(
					store,
					session,
					index % 2 ? "assistant" : "user",
					`${user} message ${index} α😀\nExact text  `,
					now - (20 - index) * 1000,
				)
				if ([3, 5, 10, 11, 13].includes(index))
					store.updateMessage(
						session,
						id,
						(message) => {
							message.reaction = index % 2 ? "heart" : "thumbs_down"
							if (index !== 5) message.reaction_created_at = now - (index === 11 ? 1000 : 3000)
							if (index === 13) message.reaction_processed = true
						},
						now,
					)
			}
		}
		step("default-threshold", ["count", "--user", "_ari"])
		step("above-threshold", ["count", "--threshold", "3", "--user", "_ari"])
		step("exact-threshold", ["count", "--threshold", "4", "--user", "_ari"])
		step("below-threshold", ["count", "--threshold", "5", "--user", "_ari"])
		step("fractional-threshold", ["count", "--threshold", "3.9", "--user", "_ari"])
		step("negative-threshold", ["count", "--threshold", "-3", "--user", "_ari"])
		step("invalid-threshold", ["count", "--threshold", "not-a-number", "--user", "_ari"])
		const rows = step("all", ["list", "--user", "_ari"]) as {
			user_id: string
			message_id: number
			type: string
			message_content: string
		}[]
		step("limit-two", ["list", "--limit", "2", "--user", "_ari"])
		step("limit-zero", ["list", "--limit", "0", "--user", "_ari"])
		step("limit-negative", ["list", "--limit", "-3", "--user", "_ari"])
		step("limit-fraction", ["list", "--limit", "2.9", "--user", "_ari"])
		step("limit-invalid", ["list", "--limit", "unknown", "--user", "_ari"])
		step("foreign-profile", ["list", "--user", "dafni"])
		step("mark-first", ["mark", "--user", "_ari"], JSON.stringify([rows[0]]))
		step("repeat-first", ["mark", "--user", "_ari"], JSON.stringify([rows[0]]))
		const store = chatStore("_ari")
		store.updateMessage(
			"a-b",
			5,
			(message) => {
				message.content = { version: 2, parts: [{ type: "text", text: "Changed since selection" }] }
			},
			now,
		)
		store.updateMessage(
			"a-b",
			10,
			(message) => {
				message.reaction = "like"
			},
			now,
		)
		step(
			"mark-stale-and-foreign",
			["mark", "--user", "_ari"],
			JSON.stringify([
				...rows,
				{ ...rows[0], user_id: "dafni" },
				{ ...rows[0], message_id: "3" },
				{ ...rows[0], message_id: 999 },
				null,
			]),
		)
		step("remaining", ["list", "--user", "_ari"])
		step("missing-user", ["list"])
		step("invalid-user", ["list", "--user", "../foreign"])
		step("missing-flag-value", ["list", "--user"])
		step("unknown-command", ["unknown", "--user", "_ari"])
		step("mark-object", ["mark", "--user", "_ari"], "{}")
		step("mark-invalid-json", ["mark", "--user", "_ari"], "{")
		const batch = chatStore("batch")
		fixtureSession(batch, "chat", "Batch acknowledgement", now)
		for (let index = 0; index < 3; index++) {
			const id = fixtureMessage(batch, "chat", "assistant", `Batch ${index}`, now)
			batch.updateMessage(
				"chat",
				id,
				(message) => {
					message.reaction = "like"
				},
				now,
			)
		}
		const selected = step("batch-list", ["list", "--user", "batch"])
		step("batch-mark", ["mark", "--user", "batch"], JSON.stringify(selected))
		step("batch-repeat", ["mark", "--user", "batch"], JSON.stringify(selected))
		const captured = JSON.parse(
			JSON.stringify({ predecessor: "75328bd4445bcb675e74c0730ad64f3ef30e5a35", steps }),
		) as unknown
		const expected: unknown = JSON.parse(readFileSync(fixture, "utf8"))
		expect(
			createHash("sha256")
				.update(JSON.stringify(expected, null, 2) + "\n")
				.digest("hex"),
		).toBe("78d39dba4311632b8af5a65d50611ba3bfe4b40abfbea90900222354af83645b")
		expect(captured).toStrictEqual(expected)
		expect(userDataDir("_ari")).toBe(join(root, "_ari"))
	} finally {
		vi.useRealTimers()
	}
}, 30000)
