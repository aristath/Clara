import { beforeEach, afterEach, expect, it, vi } from "vitest"
import { createHash } from "node:crypto"
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	renameSync,
	mkdirSync,
	writeFileSync,
	copyFileSync,
} from "node:fs"
import { dirname, join } from "node:path"
import { tmpdir } from "node:os"
import { conversationQuery } from "../chat/conversation-engine"
import { FileChatStore, chatsDirectory } from "../chat/file-store"
import { fixtureSession, fixtureSessionChange, fixtureMessage, fixtureRunRecord } from "../chat/file-test-support"
import { autonomySessionMetadata } from "../chat/internal-sessions"
import { autonomySchedules } from "../autonomy/schedule.test-support"
import { saveContextSnapshot, removeContextSnapshot } from "../chat/context-snapshot"
import { userDataDir, DEFAULT_USER_ID, saveProfiles, runWithUserContext } from "../core/users-test-support"
import { setAuthCookies } from "../core/auth-test-support"
import { markSessionPrivate, unlockSession, lockSession } from "../chat/privacy"
import { ToolJobStore } from "../tools/jobs/store"
import { closeJobFiles } from "../tools/jobs/files"
import * as runState from "../chat/run-state"
import { emitActivity } from "../observability/activity"
import { normalizeContent } from "../../../../apps/clara-ui/src/browser/index.js"
import { createRequestCookies } from "../../../server/cookies"
import type { RequestEvent } from "../http-kit"
import {
	authorizeInspector,
	inspectorSessions,
	inspectorDetail,
	inspectorContext,
	inspectorJob,
	inspectorResult,
} from "./inspector"

// Each independent installation uses a new directory. Never bypass the
// authoritative owner's observations to reuse a deleted source in a fixture.
const fixtureNative = vi.hoisted(() => ({ root: "" }))
vi.mock("../core/users", async (original) => {
	const actual = await original<typeof import("../core/users")>()
	return {
		...actual,
		userDataDir: (user = actual.currentUserId()) =>
			fixtureNative.root ? join(fixtureNative.root, user) : actual.userDataDir(user),
	}
})

const liveRuns: runState.ChatRun[] = []
let inner: FileChatStore, outer: FileChatStore, jobStore: ToolJobStore
function writeChatRecord(path: string, value: unknown) {
	mkdirSync(dirname(path), { recursive: true })
	writeFileSync(path, JSON.stringify(value) + "\n")
}

beforeEach(async () => {
	fixtureNative.root = mkdtempSync(join(tmpdir(), "clara-inspector-fixture-"))
	for (const user of ["clara", DEFAULT_USER_ID, "other"])
		for (const id of conversationQuery<string[]>({ op: "access", command: "list", userId: user }))
			conversationQuery({ op: "access", command: "forget", userId: user, sessionId: id })
	inner = new FileChatStore(chatsDirectory("clara"), "clara")
	outer = new FileChatStore(chatsDirectory(DEFAULT_USER_ID), DEFAULT_USER_ID)
	await saveProfiles([
		{ id: DEFAULT_USER_ID, label: "Primary" },
		{ id: "other", label: "Other" },
	])
	jobStore = new ToolJobStore(join(userDataDir("clara"), "actions"))
	fixtureSession(outer, "source", "Original conversation")
	fixtureSession(inner, "thought", "Private thought", 10000, 20000)
	inner.update("thought", (c) => {
		c.metadata.meta = {
			system: { kind: "inner_thought", ownerUserId: "clara" },
			innerThought: {
				status: "paused",
				pauseReason: "Repeated identical generations",
				source: {
					userId: DEFAULT_USER_ID,
					sessionId: "source",
					messageId: 1,
					callId: "call",
					promptHash: "hash",
				},
			},
		}
	})
	fixtureSession(inner, "own-time", "My own time", 5000, 15000)
	inner.update("own-time", (c) => {
		c.metadata.meta = { system: { kind: "autonomy", autonomyKind: "generic", ownerUserId: "clara" } }
	})
	fixtureSession(inner, "unrelated", "Not a thinking session")
	fixtureSession(inner, "worker", "Research worker")
	inner.update("worker", (c) => {
		c.metadata.meta = {
			system: {
				kind: "worker",
				ownerUserId: "clara",
				jobId: "job",
				parentSessionId: "thought",
				profile: "inner_thought",
			},
		}
	})
	fixtureSession(inner, "orphan", "Unrelated worker")
	inner.update("orphan", (c) => {
		c.metadata.meta = {
			system: { kind: "worker", ownerUserId: "clara", jobId: "job", parentSessionId: "unrelated" },
		}
	})
})
afterEach(async () => {
	for (const run of liveRuns.splice(0))
		await runWithUserContext(run.userId, () => runState.finishRun(run, "cancelled"))
	closeJobFiles(jobStore.root)
	rmSync(fixtureNative.root, { recursive: true, force: true })
	vi.restoreAllMocks()
	vi.useRealTimers()
})
function event(user?: string) {
	const values = new Map<string, string>()
	if (user)
		setAuthCookies(
			{
				get: (k) => values.get(k),
				set: (k, v) => {
					values.set(k, v)
				},
				delete: (k) => {
					values.delete(k)
				},
			},
			user,
		)
	return {
		cookies: createRequestCookies([...values].map(([k, v]) => `${k}=${v}`).join("; ")),
	} as unknown as RequestEvent
}
function digest(path: string): Record<string, string> {
	if (!existsSync(path)) return {}
	const rows: Record<string, string> = {}
	for (const entry of readdirSync(path, { withFileTypes: true })) {
		const file = join(path, entry.name)
		if (entry.isDirectory()) Object.assign(rows, digest(file))
		else rows[file] = createHash("sha256").update(readFileSync(file)).digest("hex")
	}
	return rows
}
function job(sessionId = "thought") {
	const j = jobStore.create({
		name: "memory_list",
		callId: sessionId,
		args: { query: "Exact args" },
		owner: { userId: "clara", sessionId, runId: "run", workspace: "/tmp" },
		resources: [],
		dependencies: [],
	})
	jobStore.claim(j.id)
	jobStore.finish(j.id, "succeeded", {
		ok: true,
		text: "The complete saved result",
		data: { literal: "<presence>not executable</presence>" },
	})
	return j
}
it("requires a real primary-account login rather than ambient or supplied identity", async () => {
	await expect(authorizeInspector(event())).rejects.toMatchObject({ status: 401 })
	await runWithUserContext(DEFAULT_USER_ID, async () => {
		await expect(authorizeInspector({ ...event(), locals: { userId: DEFAULT_USER_ID } })).rejects.toMatchObject({
			status: 401,
		})
		await expect(authorizeInspector(event("other"))).rejects.toMatchObject({ status: 403 })
	})
	await expect(authorizeInspector(event(DEFAULT_USER_ID))).resolves.toBeUndefined()
})
it("lists only thought and self-directed roots, including archives, with source provenance", () => {
	fixtureSessionChange(inner, "own-time", { archived_at: 99000 })
	const rows = inspectorSessions().sessions
	expect(rows.map((s) => s.id)).toEqual(["thought", "own-time"])
	expect(rows[0]).toMatchObject({
		kind: "thought",
		status: "paused",
		pauseReason: "Repeated identical generations",
		source: { status: "available", id: "source", name: "Original conversation" },
	})
	expect(rows[1]).toMatchObject({ kind: "autonomy", archivedAt: 99000 })
	expect(inspectorDetail("thought").children.map((s) => s.id)).toEqual(["worker"])
	expect(inspectorDetail("worker").session.kind).toBe("worker")
	for (const id of ["unrelated", "orphan", "missing", "../thought"]) expect(() => inspectorDetail(id)).toThrow()
})
it("preserves transcript reasoning, literal markup, receipts, errors and streaming text", () => {
	const content = {
		version: 2 as const,
		parts: [
			{ type: "text" as const, text: "<think>My train of thought.</think>\nA new idea." },
			{
				type: "tool_call" as const,
				id: "call",
				name: "presence_write",
				args: { content: "Exact private words" },
			},
			{
				type: "tool_result" as const,
				id: "call",
				name: "presence_write",
				result: "<presence> failed",
				isError: true,
			},
		],
	}
	fixtureMessage(inner, "thought", "user", "Foreground note", 1)
	const id = fixtureMessage(inner, "thought", "assistant", content, 2, "streaming")
	const d = inspectorDetail("thought")
	expect(d.messages.map((m) => m.id)).toEqual([id - 1, id])
	expect(d.messages[1]).toMatchObject({ content, state: "streaming" })
	expect(d.session.pauseReason).toBe("Repeated identical generations")
})
it("reads the exact latest request with run/request identity; never reconstructs absent history", () => {
	expect(inspectorContext("thought")).toEqual({ snapshot: null })
	const snapshot = {
		source: "sent" as const,
		runId: "run-2",
		requestIndex: 4,
		capturedAt: 25,
		request: {
			model: "subconcious",
			temperature: 0.8,
			messages: [
				{ role: "system", content: "SOUL and recalled memories" },
				{ role: "system", name: "clara_runtime", content: "Continue your own thought" },
				{ role: "assistant", reasoning: "saved reasoning", content: "exact response" },
			],
			tools: [{ name: "memory_list" }],
		},
	}
	saveContextSnapshot(inner.directory, "thought", snapshot)
	expect(inspectorContext("thought")).toEqual({ snapshot })
	expect(() => inspectorContext("unrelated")).toThrow()
})
it("reads complete action payloads from the canonical chat without delivery or writes", () => {
	const j = job()
	const before = digest(userDataDir("clara"))
	const result = inspectorJob("thought", j.id)
	expect(result).toMatchObject({
		job: { status: "succeeded", deliveredAt: null },
		arguments: { query: "Exact args" },
		resultAvailable: true,
		result: { text: "The complete saved result" },
	})
	expect(inspectorDetail("thought").jobs[0].deliveredAt).toBeNull()
	expect(digest(userDataDir("clara"))).toEqual(before)
	const alien = job("own-time")
	expect(() => inspectorJob("thought", alien.id)).toThrow()
	expect(() => inspectorJob("thought", "../meta.json")).toThrow()
})
it("handles absent action payloads and unrelated runtime records without modifying them", () => {
	const j = job()
	inner.update("thought", (chat) => {
		for (const items of [chat.actions ?? {}, ...chat.messages.map((message) => message.actions ?? {})]) {
			const action = items[j.id]
			if (action) {
				delete action.payloads["args.json"]
				delete action.payloads["result.json"]
			}
		}
		;((chat.state ??= {}).runs ??= {}).bad = { id: "bad", refId: "unrelated" }
	})
	expect(inspectorJob("thought", j.id)).toMatchObject({ arguments: null, result: null, resultAvailable: false })
	expect(inspectorDetail("thought").runs).toEqual([])
})
it("protects source account and locked-chat boundaries and handles deleted sources", () => {
	runWithUserContext(DEFAULT_USER_ID, () => markSessionPrivate("source", "password"))
	expect(inspectorDetail("thought").session.source).toEqual({ status: "inaccessible" })
	inner.update("thought", (c) => {
		;(c.metadata.meta.innerThought as { source: { userId: string } }).source.userId = "other"
	})
	expect(inspectorDetail("thought").session.source).toEqual({ status: "inaccessible" })
	inner.update("thought", (c) => {
		;(c.metadata.meta.innerThought as { source: { userId: string } }).source.userId = DEFAULT_USER_ID
	})
	outer.delete("source")
	expect(inspectorDetail("thought").session.source).toEqual({ status: "missing" })
})
it("exposes only a selected session's saved results and returned contributions", () => {
	inner.update("thought", (chat) => {
		;((chat.state ??= {}).results ??= {}).result = {
			id: "result",
			sessionId: "thought",
			content: "Exact large output",
			sizeBytes: 18,
			expiresAt: 99,
		}
	})
	inner.update("own-time", (chat) => {
		;((chat.state ??= {}).results ??= {}).other = {
			id: "other",
			sessionId: "own-time",
			content: "Other output",
		}
	})
	outer.update("source", (c) => {
		c.metadata.meta.innerContributions = [{ id: "thought", text: "What I returned", createdAt: 42 }]
	})
	expect(inspectorDetail("thought")).toMatchObject({
		contribution: { text: "What I returned", createdAt: 42 },
		results: [{ id: "result", sizeBytes: 18 }],
	})
	expect(inspectorResult("thought", "result")).toEqual({ content: "Exact large output" })
	expect(() => inspectorResult("thought", "other")).toThrow()
	expect(() => inspectorResult("thought", "../other")).toThrow()
})
it("reads recorded runs, queues and autonomy schedule without inferring a live generation", async () => {
	fixtureRunRecord(inner, "run", "Private run", "thought", "running", 1, 4)
	await emitActivity({
		type: "error",
		userId: "clara",
		sessionId: "thought",
		runId: "run",
		error: "Execution failed",
	})
	inner.update("thought", (chat) => {
		;((chat.state ??= {}).queue ??= {})["1"] = {
			id: 1,
			session_id: "thought",
			status: "queued",
			run_id: null,
			error: null,
		}
	})
	writeChatRecord(join(userDataDir("clara"), "autonomy", "generic.json"), {
		nextWakeAt: 100,
		completedAt: 20,
		lastRestMinutes: 30,
		cycle: null,
	})
	expect(inspectorDetail("thought")).toMatchObject({
		queue: [{ status: "queued" }],
		runs: [
			{
				status: "running",
				phase: "Run marked running; live phase unavailable",
				events: [{ eventType: "error", source: "live" }],
			},
		],
	})
	expect(inspectorDetail("own-time").schedule).toMatchObject({ nextWakeAt: 100, lastRestMinutes: 30 })
	fixtureSessionChange(inner, "own-time", { archived_at: 50 })
	expect(inspectorDetail("own-time").schedule).toBeNull()
})
it("reads each topic's own schedule without substituting the general schedule or modifying files", () => {
	const general = { kind: "generic" as const, userId: "clara" }
	autonomySchedules.begin(general, "general-run", 1000)
	autonomySchedules.request(general, "general-run", "rest-general", 5)
	autonomySchedules.complete(general, 300000, 2000)
	for (const [id, minutes] of [
		["garden", 90],
		["news", 120],
	] as const) {
		const topic = `${id}.md`
		fixtureSession(inner, id, topic)
		inner.update(id, (chat) => {
			chat.metadata.meta = { ...autonomySessionMetadata("generic", "clara", topic) }
		})
		expect(inspectorDetail(id).schedule).toBeNull()
		const scope = { ...general, topic }
		autonomySchedules.begin(scope, `${id}-run`, 1000)
		autonomySchedules.request(scope, `${id}-run`, `rest-${id}`, minutes)
		autonomySchedules.complete(scope, 300000, 3000)
	}
	const before = digest(userDataDir("clara"))
	expect(inspectorDetail("own-time").schedule).toEqual({
		nextWakeAt: 302000,
		completedAt: 2000,
		lastRestMinutes: 5,
	})
	expect(inspectorDetail("garden").schedule).toEqual({
		nextWakeAt: 5403000,
		completedAt: 3000,
		lastRestMinutes: 90,
	})
	expect(inspectorDetail("news").schedule).toEqual({
		nextWakeAt: 7203000,
		completedAt: 3000,
		lastRestMinutes: 120,
	})
	expect(digest(userDataDir("clara"))).toEqual(before)
	fixtureSessionChange(inner, "garden", { archived_at: 5000 })
	expect(inspectorDetail("garden").schedule).toBeNull()
})
it("opening and refreshing reads all recorded data without recovering a streaming session or writing any files", () => {
	fixtureMessage(inner, "thought", "assistant", normalizeContent("Still generating"), 1, "streaming")
	fixtureRunRecord(inner, "running", "Active", "thought", "running")
	const j = job()
	const before = digest(userDataDir("clara")),
		other = digest(userDataDir(DEFAULT_USER_ID))
	for (let i = 0; i < 3; i++) {
		inspectorSessions()
		inspectorDetail("thought")
		inspectorContext("thought")
		inspectorJob("thought", j.id)
	}
	expect(digest(userDataDir("clara"))).toEqual(before)
	expect(digest(userDataDir(DEFAULT_USER_ID))).toEqual(other)
})

it("distinguishes inference admission, prefill, generation and tool waiting using actual live evidence", async () => {
	const live = await runWithUserContext("clara", () => runState.createPersistentChatRun("thought", "live"))
	liveRuns.push(live)
	await runWithUserContext("clara", () => runState.setRunPhase(live, "responding"))
	await runWithUserContext("clara", () =>
		runState.emitRunContextUsage(live, { model: "test", requestIndex: 3, promptTokens: 123, totalTokens: 123 }),
	)
	const activity = async (type: string) =>
		await emitActivity({
			type,
			userId: "clara",
			sessionId: "thought",
			runId: "live",
			requestIndex: 3,
			text: type === "llm.token" ? "Ephemeral token text" : undefined,
		})
	const request1 = await activity("llm.request.started")
	expect(inspectorDetail("thought").runs[0].phase).toBe("Waiting for inference (admission or first token)")
	saveContextSnapshot(inner.directory, "thought", {
		source: "sent",
		runId: "live",
		requestIndex: 3,
		capturedAt: Date.parse(request1.ts),
		request: { model: "test", messages: [] },
	})
	expect(inspectorDetail("thought").runs[0].phase).toBe("Waiting for first token (inference queue or prefill)")
	await activity("llm.token")
	expect(inspectorDetail("thought").runs[0].phase).toBe("Generating")
	removeContextSnapshot(inner.directory, "thought")
	expect(inspectorDetail("thought").runs[0].phase).toBe("Generating")
	saveContextSnapshot(inner.directory, "thought", {
		source: "sent",
		runId: "live",
		requestIndex: 3,
		capturedAt: Date.parse(request1.ts),
		request: { model: "test", messages: [] },
	})
	expect(JSON.stringify(inspectorDetail("thought").runs[0].events)).not.toContain("Ephemeral token text")
	const request2 = await activity("llm.request.started")
	expect(inspectorDetail("thought").runs[0].phase).toBe("Waiting for inference (admission or first token)")
	saveContextSnapshot(inner.directory, "thought", {
		source: "sent",
		runId: "live",
		requestIndex: 3,
		capturedAt: Date.parse(request2.ts),
		request: { model: "test", messages: [] },
	})
	expect(inspectorDetail("thought").runs[0].phase).toBe("Waiting for first token (inference queue or prefill)")
	await activity("llm.token")
	expect(inspectorDetail("thought").runs[0].phase).toBe("Generating")
	// Full 5,100-event eviction is covered at its actual native activity owner by
	// TestNativeInspectorUsesActualRunAndActivityEvidenceForEveryPhase.
	await activity("llm.token")
	expect(inspectorDetail("thought").runs[0].phase).toBe("Generating")
	await activity("llm.request.finished")
	const j = jobStore.create({
		name: "memory_list",
		callId: "pending",
		args: {},
		owner: { userId: "clara", sessionId: "thought", runId: "live", workspace: "/tmp" },
		resources: [],
		dependencies: [],
	})
	expect(inspectorDetail("thought").runs[0].phase).toBe("Waiting for tools or background work")
	jobStore.finish(j.id, "succeeded", { ok: true, text: "Done" })
	expect(inspectorDetail("thought").runs[0].phase).toBe("Between model requests")
	await runWithUserContext("clara", () => runState.setRunPhase(live, "preparing"))
	expect(inspectorDetail("thought").runs[0].phase).toBe("Preparing context")
})
it("keeps locked private roots and their workers inaccessible and reports empty states", () => {
	runWithUserContext(DEFAULT_USER_ID, () => markSessionPrivate("source", "password"))
	const privacy = outer.readArchive("source")!.metadata.meta.privacy
	inner.update("thought", (c) => {
		c.metadata.meta.privacy = privacy
	})
	expect(() => inspectorDetail("thought")).toThrow("locked")
	expect(() => inspectorDetail("worker")).toThrow("locked")
	expect(inspectorSessions().sessions.map((s) => s.id)).toEqual(["own-time"])
	inner.delete("own-time")
	expect(inspectorSessions().sessions).toEqual([])
})

it.each(["", "archived", "workers"])(
	"keeps observed %s storage unavailable until its original directory returns",
	(namespace) => {
		fixtureSessionChange(inner, "own-time", { archived_at: 5000 })
		inspectorSessions()
		const directory = namespace ? join(inner.directory, namespace) : inner.directory,
			saved = directory + "-unavailable"
		for (const replacement of [false, true]) {
			renameSync(directory, saved)
			if (replacement) mkdirSync(directory)
			try {
				expect(() => inspectorSessions()).toThrow()
			} finally {
				if (replacement) rmSync(directory, { recursive: true })
				renameSync(saved, directory)
			}
			expect(inspectorSessions().sessions.map((s) => s.id)).toContain("thought")
		}
	},
)
it("keeps a source storage outage inaccessible and restores its provenance without writes", () => {
	expect(inspectorDetail("thought").session.source?.status).toBe("available")
	const directory = outer.directory,
		saved = directory + "-unavailable"
	renameSync(directory, saved)
	try {
		expect(inspectorDetail("thought").session.source).toEqual({ status: "inaccessible" })
	} finally {
		renameSync(saved, directory)
	}
	expect(inspectorDetail("thought").session.source?.status).toBe("available")
})
it("reports malformed selected history while a healthy private session remains readable", () => {
	const path = inner.path("thought"),
		saved = readFileSync(path),
		before = digest(userDataDir("clara"))
	writeFileSync(path, "damaged conversation")
	const broken = digest(userDataDir("clara"))
	expect(() => inspectorDetail("thought")).toThrow(/needs repair/)
	expect(inspectorSessions().warnings.length).toBeGreaterThan(0)
	expect(inspectorDetail("own-time").session.id).toBe("own-time")
	expect(digest(userDataDir("clara"))).toEqual(broken)
	writeFileSync(path, saved)
	expect(inspectorDetail("thought").session.kind).toBe("thought")
	expect(digest(userDataDir("clara"))).toEqual(before)
})

it("rejects action and saved-result metadata bound to a different physical session", () => {
	const j = job("own-time")
	inner.update("own-time", (chat) => {
		chat.actions![j.id].meta.owner = { ...(chat.actions![j.id].meta.owner as object), sessionId: "thought" }
	})
	inner.update("thought", (chat) => {
		;((chat.state ??= {}).results ??= {}).alien = {
			id: "alien",
			sessionId: "own-time",
			content: "Foreign",
			sizeBytes: 7,
			expiresAt: 99,
		}
	})
	const before = digest(userDataDir("clara")),
		detail = inspectorDetail("thought")
	expect(detail.jobs).toEqual([])
	expect(detail.results).toEqual([])
	expect(() => inspectorJob("thought", j.id)).toThrow()
	expect(() => inspectorResult("thought", "alien")).toThrow()
	expect(digest(userDataDir("clara"))).toEqual(before)
})
it("retains known schedule availability without confirming a read-only publication", () => {
	const path = join(userDataDir("clara"), "autonomy/generic.json")
	writeChatRecord(path, { nextWakeAt: 100, completedAt: 20, lastRestMinutes: 30, cycle: null })
	expect(inspectorDetail("own-time").schedule?.nextWakeAt).toBe(100)
	const saved = readFileSync(path)
	rmSync(path)
	expect(inspectorDetail("own-time").warnings).toContain("The autonomy schedule is unavailable.")
	writeFileSync(path, saved)
	expect(inspectorDetail("own-time").schedule?.nextWakeAt).toBe(100)
})

it("uses current trusted unlock grants for a private root and its workers", () => {
	runWithUserContext("clara", () => markSessionPrivate("thought", "fixture-password", inner))
	expect(() => inspectorDetail("worker")).toThrow("locked")
	runWithUserContext("clara", () => expect(unlockSession("thought", "fixture-password", inner)).toBe("ok"))
	const before = digest(userDataDir("clara"))
	expect(inspectorDetail("thought").session.id).toBe("thought")
	expect(inspectorDetail("worker").session.id).toBe("worker")
	expect(digest(userDataDir("clara"))).toEqual(before)
	runWithUserContext("clara", () => lockSession("thought", inner, false))
	expect(() => inspectorDetail("thought")).toThrow("locked")
	expect(() => inspectorDetail("worker")).toThrow("locked")
})
it("isolates duplicate conversation identities while healthy private history stays readable", () => {
	const archived = join(inner.directory, "archived")
	mkdirSync(archived, { recursive: true })
	copyFileSync(inner.path("thought"), join(archived, "thought.md"))
	const before = digest(userDataDir("clara")),
		result = inspectorSessions()
	expect(result.sessions.map((s) => s.id)).toContain("own-time")
	expect(result.warnings.length).toBeGreaterThan(0)
	expect(inspectorDetail("own-time").session.kind).toBe("autonomy")
	expect(digest(userDataDir("clara"))).toEqual(before)
})

it("preserves array-represented legacy runtime records without rewriting them", () => {
	const path = inner.path("thought")
	const state = {
		runs: [{ id: "legacy-run", refId: "thought", status: "running", createdAt: 1, updatedAt: 2, error: null }],
		queue: [{ id: 1, session_id: "thought", status: "queued", run_id: null, error: null }],
		results: [{ id: "0", sessionId: "thought", content: "Legacy result", sizeBytes: 13, expiresAt: 99 }],
	}
	writeFileSync(path, readFileSync(path, "utf8") + "<!-- clara:state -->\n" + JSON.stringify(state) + "\n\n")
	const before = digest(userDataDir("clara")),
		view = inspectorDetail("thought")
	expect(view.runs).toMatchObject([{ id: "legacy-run", phase: "Run marked running; live phase unavailable" }])
	expect(view.queue).toEqual([{ id: 1, status: "queued", runId: null, error: null }])
	expect(view.results).toEqual([{ id: "0", sizeBytes: 13, expiresAt: 99 }])
	expect(inspectorResult("thought", "0")).toEqual({ content: "Legacy result" })
	expect(digest(userDataDir("clara"))).toEqual(before)
})
