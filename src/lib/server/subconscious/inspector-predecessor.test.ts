import { afterEach, expect, it, vi } from "vitest"
import { createHash } from "node:crypto"
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { userDataDir } from "../core/users"
import { conversationQuery } from "../chat/conversation-engine"
import { inspectorSessions, inspectorDetail, inspectorContext, inspectorJob, inspectorResult } from "./inspector"

interface Case {
	name: string
	args: string[]
	state: string
	value?: unknown
	error?: { name: string; message: string; status: number | null; body: unknown }
	live: Record<string, unknown>
	contexts: Record<string, unknown>
	activity: unknown[]
	unlocked: Record<string, string[]>
}
const fixture = JSON.parse(
	readFileSync(
		new URL("../../../../packages/conversations/testdata/inspector-predecessor.json", import.meta.url),
		"utf8",
	),
) as { states: Record<string, Record<string, string>>; cases: Case[] }
const current = vi.hoisted<{ case: Case | undefined; root: string }>(() => ({ case: undefined, root: "" }))
vi.mock("../core/users", async (original) => {
	const actual = await original<typeof import("../core/users")>()
	return {
		...actual,
		userDataDir: (user = actual.currentUserId()) =>
			current.root ? join(current.root, user) : actual.userDataDir(user),
	}
})
vi.mock("../chat/run-state", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../chat/run-state")>()
	return {
		...actual,
		getChatRun: (_runId: string | null, id: string | null) => (id ? (current.case?.live[id] ?? null) : null),
	}
})
vi.mock("../chat/context-snapshot", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../chat/context-snapshot")>()
	return { ...actual, readContextSnapshot: (_directory: string, id: string) => current.case?.contexts[id] ?? null }
})
vi.mock("../observability/activity", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../observability/activity")>()
	return { ...actual, recentActivity: () => current.case?.activity ?? [] }
})
const users = [
	...new Set(Object.values(fixture.states).flatMap((files) => Object.keys(files).map((path) => path.split("/")[0]))),
]
function snapshot() {
	const out: Record<string, string> = {}
	function visit(path: string, key: string) {
		if (!existsSync(path)) return
		for (const entry of readdirSync(path, { withFileTypes: true })) {
			const file = join(path, entry.name),
				name = key + "/" + entry.name
			if (entry.isDirectory()) visit(file, name)
			else out[name] = createHash("sha256").update(readFileSync(file)).digest("hex")
		}
	}
	for (const user of users) visit(userDataDir(user), user)
	return out
}
afterEach(() => {
	if (current.root) rmSync(current.root, { recursive: true, force: true })
})
it.each(fixture.cases.map((row, index) => ({ row, label: `${index}: ${row.name} ${row.args.join(" ")}` })))(
	"matches the actual TS predecessor $label",
	({ row }) => {
		current.root = mkdtempSync(join(tmpdir(), "clara-inspector-oracle-"))
		for (const [path, body] of Object.entries(fixture.states[row.state])) {
			const [user, ...parts] = path.split("/"),
				file = join(userDataDir(user), ...parts)
			mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
			writeFileSync(file, Buffer.from(body, "base64"), { mode: 0o600 })
		}
		current.case = row
		for (const user of users) {
			for (const id of conversationQuery<string[]>({ op: "access", command: "list", userId: user }))
				conversationQuery({ op: "access", command: "forget", userId: user, sessionId: id })
			for (const id of row.unlocked[user] ?? []) {
				const { slot } = conversationQuery<{ slot: string }>({
					op: "access",
					command: "begin",
					change: "unlock",
					userId: user,
					sessionId: id,
				})
				conversationQuery({
					op: "access",
					command: "finish",
					userId: user,
					sessionId: id,
					slot,
					result: { grant: true },
				})
			}
		}
		const before = snapshot()
		const call = () => {
			const [id, key] = row.args
			switch (row.name) {
				case "sessions":
					return inspectorSessions()
				case "detail":
					return inspectorDetail(id)
				case "context":
					return inspectorContext(id)
				case "job":
					return inspectorJob(id, key)
				case "result":
					return inspectorResult(id, key)
				default:
					throw new Error("Unknown predecessor operation")
			}
		}
		let outcome: unknown
		try {
			outcome = { value: JSON.parse(JSON.stringify(call())) as unknown }
		} catch (error) {
			const e = error as Error & { status?: number; body?: unknown }
			outcome = { error: { name: e.name, message: e.message, status: e.status ?? null, body: e.body ?? null } }
		}
		expect(outcome).toEqual(row.error ? { error: row.error } : { value: row.value })
		expect(JSON.stringify(outcome)).toBe(JSON.stringify(row.error ? { error: row.error } : { value: row.value }))
		expect(snapshot()).toEqual(before)
	},
)
