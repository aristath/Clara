import { afterEach, expect, it } from "vitest"
import { readFileSync } from "node:fs"
import { chatStore } from "../lib/server/chat/file-store"
import { fixtureSession } from "../lib/server/chat/file-test-support"
import { updateChatSession } from "../lib/server/chat/sessions"
import { runWithUserContext } from "../lib/server/core/users"
import { CLARA_DIR } from "../lib/server/core/paths"
import { domainObservations, domainTransport } from "../lib/server/core/domain-client"
import { GoTransportError } from "../lib/server/core/go-engine"
import { conversationRoutes } from "./test-conversation-api"
import { enableTestCoreEffects, interceptTestCoreEffect, restartTestCoreOwner } from "./test-core-owner"

afterEach(() => interceptTestCoreEffect())

it.each(["prepared", "saved"])(
	"recovers a public conversation mutation after Core is killed with its %s continuation retained",
	async (stage) => {
		await runWithUserContext(`public-owner-loss-${stage}`, async () => {
			const files = chatStore()
			fixtureSession(files, "chat", "Original title")
			await enableTestCoreEffects(CLARA_DIR)
			let release!: () => void, reached!: () => void
			const gate = new Promise<void>((resolve) => {
				release = resolve
			})
			const retained = new Promise<void>((resolve) => {
				reached = resolve
			})
			let captured: Record<string, unknown> | undefined
			interceptTestCoreEffect(async (request) => {
				const pending = (request.args as { pending?: Record<string, unknown> } | undefined)?.pending
				if (captured || request.action !== "domainObservations" || pending?.domain !== "conversation-write")
					return
				if ((pending.request as { command?: string } | undefined)?.command !== "session-update") return
				if ((pending.saved !== undefined) !== (stage === "saved")) return
				captured = pending
				reached()
				await gate
			})
			// Transport the public request once. Reissuing the whole HTTP mutation
			// would conceal whether its Go-authored continuation actually recovered.
			const lost = domainTransport
				.async({
					domain: "_test-http",
					method: "PUT",
					path: "/api/sessions/chat",
					raw: JSON.stringify({ name: "Accepted title" }),
					user: `public-owner-loss-${stage}`,
				})
				.catch((error: unknown) => error)
			let expected: string | undefined
			try {
				await retained
				await restartTestCoreOwner()
				if (stage === "saved") {
					updateChatSession("chat", { name: "Newer edit" })
					expected = readFileSync(files.path("chat"), "utf8")
				}
			} finally {
				release()
			}
			expect(await lost).toBeInstanceOf(GoTransportError)
			expect(captured?.callId).toEqual(expect.any(String))
			const { GET } = conversationRoutes("/api/sessions/[id]")
			await GET({ params: { id: "chat" } } as unknown as Parameters<typeof GET>[0])
			await expect
				.poll(() => domainObservations().active.some((call) => call.callId === captured!.callId))
				.toBe(false)
			expect(files.session("chat")?.name).toBe(stage === "saved" ? "Newer edit" : "Accepted title")
			if (expected) expect(readFileSync(files.path("chat"), "utf8")).toBe(expected)
		})
	},
)
