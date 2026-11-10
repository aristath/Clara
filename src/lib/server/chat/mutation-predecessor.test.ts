import { deleteChatSession, deleteChatMessages, replaceChatMessages } from "../../../server/test-conversation-api"
import { modelTestClient } from "../llm/http-test-support"
import { it, expect, vi } from "vitest"
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { join, relative } from "node:path"
import { homedir } from "node:os"
import * as sessions from "./sessions"
import * as titles from "./titles"
import { generateChatTitle } from "./native-model-test-support"
import { chatStore } from "./file-store"
import { fixtureSession, fixtureMessage, fixtureQueueRecord } from "./file-test-support"
import { createHash } from "node:crypto"
import { currentUserId, runWithUserContext, userDataDir } from "../core/users"
import { onChatMessageFinalized } from "./file-store"
import { subscribeSessionChanges } from "../audio/session-changes"
import { subscribeActivity } from "../observability/activity"
import { compactSource } from "./compact-view"
import { getToolJobStore } from "../tools/jobs/runtime-store"
import { createPersistentChatRun, finishRun } from "./run-state"
import { lockSession, markSessionPrivate, unlockSession } from "./privacy"
import { compareMutationPredecessor } from "./mutation-predecessor-comparison"
import { domainObservations } from "../core/domain-client"
import { setTimeout as sleep } from "node:timers/promises"
import { interceptTestCoreEffect, restartTestCoreOwner } from "../../../server/test-core-owner"

const controlled = vi.hoisted(() => ({ uuid: 0, intent: 0, failure: 0, effects: [] as unknown[] }))
vi.mock("../../../server/test-conversation-api", async (original) => {
	const actual = await original<typeof import("../../../server/test-conversation-api")>()
	return {
		...actual,
		...Object.fromEntries(
			(["deleteChatSession", "deleteChatMessages", "replaceChatMessages"] as const).map((name) => [
				name,
				(...args: unknown[]) => {
					if (controlled.failure && --controlled.failure === 0)
						throw Object.assign(new Error("Fixture publication failed"), { storage: true })
					return (actual[name] as (...args: unknown[]) => unknown)(...args)
				},
			]),
		),
	}
})
vi.mock("node:crypto", async (original) => ({
	...(await original<typeof import("node:crypto")>()),
	randomBytes: (size: number) => Buffer.alloc(size, 7),
	randomUUID: () => `11111111-1111-4111-8111-${String(++controlled.intent).padStart(12, "0")}`,
}))

vi.mock("./conversation-engine", async (original) => {
	const actual = await original<typeof import("./conversation-engine")>()
	return {
		...actual,
		conversationQuery: <T>(request: Record<string, unknown>): T => {
			if (
				controlled.failure &&
				(request.op === "write" ||
					request.op === "remove" ||
					(request.op === "autonomy" &&
						request.action === "mutation" &&
						![
							"title-input",
							"title-repairs",
							"reaction-read",
							"reaction-target",
							"history-target",
						].includes(String(request.command))))
			) {
				controlled.failure--
				if (controlled.failure === 0)
					throw Object.assign(new Error("Fixture publication failed"), { storage: true })
			}
			return actual.conversationQuery<T>(request)
		},
	}
})

const base = 1700000000123
function snapshot(root: string) {
	const result: Record<string, unknown> = {}
	function visit(directory: string) {
		if (!existsSync(directory)) return
		for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
			a.name.localeCompare(b.name),
		)) {
			const path = join(directory, entry.name)
			result[relative(root, path)] = {
				mode: statSync(path).mode & 0o777,
				...(entry.isFile() ? { text: readFileSync(path, "utf8") } : { directory: true }),
			}
			if (entry.isDirectory()) visit(path)
		}
	}
	visit(root)
	return result
}

it("preserves decisions and publications captured from the actual TS conversation mutations", async () => {
	vi.useFakeTimers()
	let transportUUID = 0
	const uuid = vi
		.spyOn(crypto, "randomUUID")
		.mockImplementation(() => `22222222-2222-4222-8222-${String(++transportUUID).padStart(12, "0")}`)
	function createSession(name: unknown) {
		// Canonical IDs stay independent of new transport acknowledgement IDs.
		uuid.mockReturnValueOnce(`00000000-0000-4000-8000-${String(++controlled.uuid).padStart(12, "0")}`)
		return sessions.createChatSession(name)
	}
	const cases: unknown[] = []
	async function scenario(
		name: string,
		body: (step: (label: string, operation: () => unknown) => Promise<void>) => Promise<void>,
	) {
		controlled.uuid = 0
		controlled.intent = 0
		controlled.effects = []
		controlled.failure = 0
		vi.setSystemTime(base)
		await runWithUserContext(`mutation-fixture-${name}`, async () => {
			// The immutable clear capture stops at the saved cancellation intent:
			// its executor was mocked. Keep native execution offline while
			// comparing every byte; mutation-cancellation covers real settlement.
			// Restart before subscribing so activity observation stays continuous.
			if (name.startsWith("clear-")) await restartTestCoreOwner()
			const store = chatStore(),
				notifications: unknown[] = [],
				steps: unknown[] = []
			const user = currentUserId()
			const verified = new Set<string>()
			const published = new Set<string>()
			interceptTestCoreEffect((request) => {
				const pending = (request.args as { pending?: Record<string, unknown> } | undefined)?.pending
				if (
					request.action === "domainObservations" &&
					pending?.domain === "conversation-write" &&
					pending.user === user
				) {
					const fields = pending.request as { updateReadState?: boolean }
					const result = pending.saved as { changed?: string[]; finalized?: string[] } | undefined
					// These facts now go directly to native recall/voice owners. Compare
					// the actual retained publication with the original callback oracle;
					// native warm/held-voice tests prove the assembled consumers.
					if (fields.updateReadState !== false)
						for (const id of result?.changed ?? []) {
							const key = `${String(pending.callId)}:${id}`
							if (published.has(key)) continue
							published.add(key)
							notifications.push({ sessionChange: true })
							if (result?.finalized?.includes(id)) notifications.push({ finalized: id })
						}
				}
				if (
					!/^delete-(queued|running|pending|succeeded)$/.test(name) ||
					request.action !== "domainObservations" ||
					pending?.domain !== "conversation-write" ||
					pending.user !== user ||
					pending.stopped !== true ||
					pending.saved !== undefined
				)
					return Promise.resolve()
				// Observe the real canonical cancellation before the reserved
				// deletion unlinks the document. No retired TS cancellation spy
				// can stand in for this native effect.
				return Promise.resolve(
					runWithUserContext(user, () => {
						const id = "11111111-1111-4111-8111-111111111111"
						const job = getToolJobStore().getMetadata(id)
						expect(job).toBeDefined()
						if (name.endsWith("succeeded")) {
							expect(job!.status).toBe("succeeded")
						} else {
							expect(job!.cancelRequested).toBe(true)
							expect(job!.status).toBe("cancelled")
							if (!verified.has(id)) {
								verified.add(id)
								controlled.effects.push({ cancel: id })
							}
						}
					}),
				)
			})
			const stopSessions = subscribeSessionChanges(() => notifications.push({ sessionChange: true }))
			const stopMessages = onChatMessageFinalized((files, id) => {
				if (files.directory === store.directory) notifications.push({ finalized: id })
			})
			const observedUsers = [currentUserId(), ...(name === "accounts" ? ["mutation-fixture-other-account"] : [])]
			const stopActivity = observedUsers.map((user) =>
				runWithUserContext(user, () =>
					subscribeActivity((event) => {
						if (event.event.userId === currentUserId()) {
							// Native activity uses its own process clock, not Vitest's Date.
							expect(Number.isFinite(Date.parse(event.ts))).toBe(true)
							expect(Date.parse(event.ts)).toBeLessThanOrEqual(vi.getRealSystemTime())
							notifications.push({ activity: { ...event.event, ts: new Date(Date.now()).toISOString() } })
						}
					}),
				),
			)
			try {
				await body(async (label, operation) => {
					vi.setSystemTime(base + steps.length * 1000)
					let result: unknown, error: unknown
					try {
						result = await operation()
					} catch (cause) {
						const value = cause as Error & { status?: number; body?: unknown }
						error = { name: value.name, message: value.message, status: value.status, body: value.body }
					}
					const deadline = vi.getRealSystemTime() + 3000
					while (
						domainObservations().active.some(
							(call) => call.domain === "activity" && observedUsers.includes(String(call.user)),
						)
					) {
						if (vi.getRealSystemTime() >= deadline)
							throw new Error("Native mutation activity did not settle")
						await sleep(1)
					}
					steps.push({
						label,
						result,
						error,
						notifications: notifications.splice(0),
						effects: controlled.effects.splice(0),
						files: snapshot(userDataDir()),
					})
				})
			} finally {
				interceptTestCoreEffect()
				stopSessions()
				stopMessages()
				await Promise.all(stopActivity.map((stop) => stop()))
				controlled.failure = 0
			}
			cases.push({ name, steps })
		})
	}
	function seed(name = "Fixture", text = "Original question") {
		const store = chatStore()
		fixtureSession(store, "chat", name, base)
		// These are preexisting predecessor rows, not new append requests. Keep
		// their original absence of receipts while exercising native mutations.
		const user = fixtureMessage(store, "chat", "user", text, base)
		const assistant = fixtureMessage(store, "chat", "assistant", "Original answer", base + 1)
		return { store, user, assistant }
	}
	function pendingJob(messageId: number, status: "queued" | "running" | "pending" | "succeeded" = "queued") {
		const store = getToolJobStore()
		// Seed a real canonical job with a fixed identity. The already-native job
		// creator uses OS entropy; it is outside this migration's TS predecessor.
		const id = "11111111-1111-4111-8111-111111111111"
		store.files.commit(
			{
				id,
				name: "fixture",
				callId: "accepted-call",
				owner: {
					userId: currentUserId(),
					sessionId: "chat",
					messageId,
					runId: "accepted-run",
					workspace: "/fixture/workspace",
				},
				resources: [],
				dependencies: [],
				cancelRequested: false,
				revision: 0,
				order: base * 1000,
				callKey: "accepted-run:accepted-call",
				status: "queued",
				external: [],
				resultRevision: null,
				createdAt: base,
				updatedAt: base,
				deliveredAt: null,
				summary: {
					argumentsPreview: '{"value":"Retain accepted work"}',
					outcomePreview: null,
					ok: null,
					filename: null,
					path: null,
					assetIds: [],
					artifacts: [],
				},
				event: null,
			},
			{ "args.json": { value: "Retain accepted work" } },
		)
		const job = store.get(id)!
		if (status === "running") store.claim(job.id)
		if (status === "pending") store.pending(job.id, [], { ok: true, text: "Accepted once" })
		if (status === "succeeded")
			store.finish(job.id, "succeeded", { ok: true, text: "Accepted once", data: { retained: true } })
		return job
	}
	function queued() {
		return fixtureQueueRecord({
			session_id: "chat",
			request_id: "accepted-input",
			content: '"Pending input"',
			options: "{}",
			status: "queued",
			message_id: null,
			run_id: null,
			error: null,
			created_at: base,
		})
	}
	async function client(text: string, before?: () => void | Promise<void>) {
		return modelTestClient((request) => {
			controlled.effects.push({ modelRequest: request })
			return {
				async *[Symbol.asyncIterator]() {
					await before?.()
					await Promise.resolve()
					yield { choices: [{ index: 0, delta: { content: text } }] }
				},
			}
		})
	}

	try {
		await scenario("create", async (step) => {
			for (const name of [undefined, null, "  Manual name  ", "   ", 42])
				await step(`create-${String(name)}`, () => createSession(name))
		})
		await scenario("metadata", async (step) => {
			seed()
			await step("rename", () => sessions.updateChatSession("chat", { name: "  Explicit name  " }))
			await step("fallback", () => sessions.updateChatSession("chat", { name: "" }))
			await step("settings", () =>
				sessions.updateChatSession("chat", {
					agent_id: "agent",
					advanced_tools_enabled: true,
					reasoning_effort: "high",
					chat_brain: "subconscious",
				}),
			)
			await step("archive", () => sessions.updateChatSession("chat", { archived: true }))
			await step("archived-listening", () => sessions.updateChatSession("chat", { listening_mode: "wake" }))
			await step("restore", () =>
				sessions.updateChatSession("chat", { archived: false, listening_mode: "always-on", agent_id: null }),
			)
			await step("missing", () => sessions.updateChatSession("missing", { name: "Not created" }))
		})
		await scenario("listening", async (step) => {
			seed()
			fixtureSession(chatStore(), "other", "Other", base)
			await step("first", () => sessions.updateChatSession("other", { listening_mode: "wake" }))
			await step("transfer", () => sessions.updateChatSession("chat", { listening_mode: "always-on" }))
			await step("archive-disables", () => sessions.updateChatSession("chat", { archived: true }))
		})
		await scenario("append", async (step) => {
			fixtureSession(chatStore(), "chat", "New chat", base)
			chatStore().update("chat", (chat) => {
				chat.metadata.name_source = "pending"
			})
			await step("user-and-title", () =>
				sessions.appendChatMessage("chat", "user", "### Build a quiet home. More details."),
			)
			await step("mixed-assistant", () =>
				sessions.appendChatMessage("chat", "assistant", {
					version: 2,
					parts: [
						{ type: "text", text: "Reply" },
						{ type: "tool_result", id: "call", name: "fixture", result: "Accepted" },
						{ type: "image", assetId: "asset", filename: "fixture.png", mimeType: "image/png" },
					],
				}),
			)
			await step("missing", () => sessions.appendChatMessage("missing", "user", "Do not recreate"))
		})
		for (const explicit of [true, false])
			await scenario(`replace-${explicit ? "ids" : "legacy"}`, async (step) => {
				const { store, assistant } = seed()
				store.updateMessage("chat", assistant, (message) => {
					message.reaction = "heart"
					message.request_id = "accepted-receipt"
				})
				const old = store.messages("chat")
				store.updateMessage("chat", assistant, (message) => {
					message.content.parts.push({ type: "text", text: "New background result" })
				})
				queued()
				await step("replace", () =>
					replaceChatMessages(
						"chat",
						explicit ? old : old.map(({ role, content }) => ({ role, content })),
						assistant,
					),
				)
				await step("new-tail", () =>
					replaceChatMessages("chat", [
						{ id: old[0].id, role: "user", content: "Client is stale" },
						{ role: "user", content: "New tail" },
					]),
				)
			})
		await scenario("stale", async (step) => {
			const { store, user, assistant } = seed()
			const old = store.messages("chat")
			await step("last-id", () => replaceChatMessages("chat", old, user))
			await step("foreign-id", () =>
				replaceChatMessages("chat", [{ id: assistant + 999, role: "user", content: "Foreign" }]),
			)
			await step("reordered", () => replaceChatMessages("chat", [...old].reverse()))
			const run = await createPersistentChatRun("chat", "live-run")
			await step("live-run", () => replaceChatMessages("chat", []))
			await finishRun(run, "done")
		})
		await scenario("cleanup", async (step) => {
			const { store, user, assistant } = seed()
			store.update("chat", (chat) => {
				chat.note = "Obsolete note"
				chat.metadata.meta.custom = { preserve: ["unknown", 2] }
				chat.metadata.meta.related_memories = ["obsolete"]
				chat.state = {
					reader: { preserve: "until edit" },
					checkpoints: { old: {} },
					results: { old: { messageId: assistant } },
					runs: {
						old: {
							id: "old",
							kind: "chat",
							title: "Old",
							refId: "chat",
							status: "done",
							summary: null,
							error: null,
							createdAt: base + 1,
							updatedAt: base + 1,
							sequenceId: 9,
						},
					},
				}
				chat.messages[0].compact = {
					version: 4,
					source: compactSource(chat.messages[0]),
					messageId: user,
					segments: [{ type: "text", text: "Compact" }],
					methods: ["fixture"],
					createdAt: base,
				}
			})
			await step("remove-final", () =>
				replaceChatMessages("chat", [{ id: user, role: "user", content: "Ignored retained content" }]),
			)
			await step("clear", () => deleteChatMessages("chat"))
		})
		for (const status of ["queued", "running", "pending", "succeeded"] as const)
			for (const operation of ["replace", "clear", "delete"] as const)
				await scenario(`${operation}-${status}`, async (step) => {
					const { user, assistant } = seed()
					pendingJob(assistant, status)
					queued()
					await step(operation, () =>
						operation === "replace"
							? replaceChatMessages("chat", [{ id: user, role: "user", content: "Retained" }])
							: operation === "clear"
								? deleteChatMessages("chat")
								: deleteChatSession("chat"),
					)
					await step("repeat", () =>
						operation === "replace"
							? replaceChatMessages("chat", [{ id: user, role: "user", content: "Retained" }])
							: operation === "clear"
								? deleteChatMessages("chat")
								: deleteChatSession("chat"),
					)
				})
		await scenario("reactions", async (step) => {
			const { user } = seed()
			await step("set", () => sessions.setMessageReaction(user, "heart"))
			await step("read", () => ({
				one: sessions.getMessageReaction(user),
				all: sessions.getSessionReactions("chat"),
			}))
			await step("change", () => sessions.setMessageReaction(user, "thumbs-up"))
			await step("delete", () => sessions.deleteMessageReaction(user))
			await step("repeat-delete", () => sessions.deleteMessageReaction(user))
			await step("missing", () => sessions.setMessageReaction(999999, "heart"))
		})
		await scenario("privacy", async (step) => {
			seed()
			markSessionPrivate("chat", "synthetic fixture password")
			await step("locked-rename", () => sessions.updateChatSession("chat", { name: "Denied" }))
			await step("locked-archive", () => sessions.updateChatSession("chat", { archived: true }))
			await step("unlock", () => unlockSession("chat", "synthetic fixture password"))
			await step("rename", () => sessions.updateChatSession("chat", { name: "Private name" }))
			lockSession("chat", chatStore(), false)
			await step("public", () => sessions.getPublicChatSession("chat"))
		})
		for (const kind of ["generated", "manual", "deleted", "invalid", "greeting"])
			await scenario(`title-${kind}`, async (step) => {
				const { store } = seed(
					"New chat",
					kind === "greeting" ? "Hey Clara!" : "Help plan a quiet three-day trip to Naxos",
				)
				store.update("chat", (chat) => {
					chat.metadata.name_source = "pending"
				})
				await step("fallback", () => {
					titles.repairPendingChatTitles(store)
				})
				await step("generate", async () =>
					generateChatTitle({
						store,
						sessionId: "chat",
						model: "fixture-model",
						client: await client(
							kind === "invalid" ? "New chat" : '### Chat title: "Naxos Holiday Planning"',
							async () => {
								if (kind === "manual") sessions.updateChatSession("chat", { name: "My manual title" })
								if (kind === "deleted") await deleteChatSession("chat")
							},
						),
					}),
				)
				await step("repair", () => titles.repairPendingChatTitles(store))
			})
		await scenario("publication-failure", async (step) => {
			seed()
			controlled.failure = 1
			await step("failed-replace", () => replaceChatMessages("chat", []))
			await step("retry-replace", () => replaceChatMessages("chat", []))
		})
		for (const operation of ["create", "metadata", "archive", "append", "reaction", "clear", "delete"])
			await scenario(`failure-${operation}`, async (step) => {
				const { user } = seed()
				const mutate = async () => {
					switch (operation) {
						case "create":
							return createSession("New fixture")
						case "metadata":
							return sessions.updateChatSession("chat", { name: "Renamed" })
						case "archive":
							return sessions.updateChatSession("chat", { archived: true })
						case "append":
							return sessions.appendChatMessage("chat", "user", "Retain my input")
						case "reaction":
							return sessions.setMessageReaction(user, "heart")
						case "clear":
							return deleteChatMessages("chat")
						case "delete":
							return deleteChatSession("chat")
					}
				}
				controlled.failure = 1
				await step("failed", mutate)
				await step("retry", mutate)
			})
		await scenario("listening-failure", async (step) => {
			seed()
			fixtureSession(chatStore(), "other", "Other", base)
			sessions.updateChatSession("other", { listening_mode: "wake" })
			controlled.failure = 2
			await step("transfer-fails-second-write", () =>
				sessions.updateChatSession("chat", { listening_mode: "always-on" }),
			)
			await step("retry", () => sessions.updateChatSession("chat", { listening_mode: "always-on" }))
		})
		await scenario("internal", async (step) => {
			seed()
			fixtureSession(chatStore(), "worker", "Worker", base)
			fixtureSession(chatStore(), "autonomy", "Autonomy", base)
			chatStore().update("worker", (chat) => {
				chat.metadata.meta = {
					system: {
						kind: "worker",
						jobId: "fixture-job",
						ownerUserId: currentUserId(),
						parentSessionId: "chat",
					},
					listening_mode: "disabled",
				}
			})
			chatStore().update("autonomy", (chat) => {
				chat.metadata.meta = {
					system: { kind: "autonomy", autonomyKind: "generic", ownerUserId: currentUserId() },
				}
			})
			await step("listing", () => sessions.listChatSessions(false))
			await step("worker", () => sessions.updateChatSession("worker", { name: "Worker renamed" }))
			await step("autonomy", () => sessions.updateChatSession("autonomy", { name: "Not a foreground chat" }))
		})
		await scenario("accounts", async (step) => {
			const own = seed().store
			const otherUser = "mutation-fixture-other-account"
			const other = runWithUserContext(otherUser, () => seed("Other account").store)
			await step("own-rename", () => sessions.updateChatSession("chat", { name: "Own account" }))
			await step("inspect-both", () => ({
				own: own.read("chat"),
				other: other.read("chat"),
				otherFiles: snapshot(userDataDir(otherUser)),
			}))
		})
		await scenario("damaged", async (step) => {
			seed()
			fixtureSession(chatStore(), "damaged", "Damaged", base)
			writeFileSync(chatStore().path("damaged"), "incomplete manual edit")
			await step("healthy", () => sessions.updateChatSession("chat", { name: "Still usable" }))
			await step("damaged", () => sessions.updateChatSession("damaged", { name: "Preserve source" }))
		})
		const result = JSON.parse(
			JSON.stringify({ predecessor: "8b159c58a4432a61e0ae99917406e4e20c275628", cases }).replaceAll(
				homedir(),
				"<TEST_HOME>",
			),
		) as { cases: unknown[] }
		expect(result.cases.length).toBeGreaterThanOrEqual(28)
		const output = process.env.CLARA_CAPTURE_CONVERSATION_MUTATIONS
		if (output) writeFileSync(output, JSON.stringify(result, null, 2) + "\n")
		else {
			const capture = JSON.parse(
				readFileSync(join(process.cwd(), "packages/conversations/testdata/mutation-predecessor.json"), "utf8"),
			) as { cases: { name: string }[] }
			expect(
				createHash("sha256")
					.update(JSON.stringify(capture, null, 2) + "\n")
					.digest("hex"),
			).toBe("40fdc0d56fa172d93511356511166ebf3f61d798f15c56e5b14afaae4d2228f3")
			// The 42 pure title decisions are compared directly in Go against
			// the same immutable capture; no production RPC exists just for tests.
			// Title publication failure moved past this old TS fault hook.
			// TestNativeChatTitleRetainsAcceptedOutputAcrossPublicationRepair now
			// exercises the real model and native fault/retry with one request.
			compareMutationPredecessor(
				result.cases,
				capture.cases.filter(
					(row: { name: string }) => row.name !== "title-rules" && row.name !== "failure-title",
				),
			)
		}
	} finally {
		vi.restoreAllMocks()
		vi.useRealTimers()
	}
}, 30_000)
