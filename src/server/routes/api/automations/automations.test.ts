import { testAutomationStore as createAutomationStore } from "$lib/server/automations/test-support"
import { testAppRoot } from "$lib/server/core/app-store/test-support"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { __setAutomationStoreForTests, type AutomationStore } from "$lib/server/automations/store"
import { __setAppHandleForTests, createAppStore, type AppHandle } from "$lib/server/core/app-store"
import { createUserStateDb } from "$lib/server/core/user-db"
import type { RequestEvent } from "$lib/server/http-kit"
import { DELETE, GET as GET_ONE, PATCH } from "./[id]/route"
import { POST as RESTORE } from "./[id]/restore/route"
import { GET as GET_RUNS } from "./[id]/runs/route"
import { POST as APPROVE_RUN } from "./runs/[id]/approve/route"
import { POST as CANCEL_RUN } from "./runs/[id]/cancel/route"
import { POST as DENY_RUN } from "./runs/[id]/deny/route"
import { GET as GET_OPEN_RUNS } from "./runs/route"
import { GET, POST } from "./route"

describe("automation API", () => {
	let app: AppHandle
	let userDb: ReturnType<typeof createUserStateDb>
	let store: AutomationStore

	beforeEach(() => {
		app = createAppStore(testAppRoot())
		userDb = createUserStateDb(":memory:")
		store = createAutomationStore(userDb.db)
		__setAppHandleForTests(app)
		__setAutomationStoreForTests(store)
	})

	afterEach(() => {
		__setAutomationStoreForTests(null)
		__setAppHandleForTests(null)
		app.close()
		userDb.db.close()
	})

	it("provides the complete create, list, detail, update, archive, restore, and history contract", async () => {
		const createResponse = await POST(
			event("http://test/api/automations", {
				method: "POST",
				body: {
					name: "Evening review",
					trigger: {
						kind: "time",
						at: { year: 2026, month: 8, day: 28, hour: 21, timeZone: "Europe/Athens" },
					},
					action: { kind: "notify", title: "Review", body: "Review the day." },
					authority: "confirmation",
					cooldown_minutes: 15,
				},
			}),
		)
		expect(createResponse.status).toBe(201)
		const created = (await createResponse.json()) as { id: string; revision: number; device_available: boolean }
		expect(created).toMatchObject({ revision: 1, device_available: true })

		const listResponse = GET(event("http://test/api/automations?q=review&archived=active"))
		const list = (await listResponse.json()) as { automations: { id: string }[] }
		expect(list.automations.map((rule) => rule.id)).toEqual([created.id])

		const detailResponse = GET_ONE(event(`http://test/api/automations/${created.id}`, {}, created.id))
		expect(await detailResponse.json()).toMatchObject({ id: created.id, name: "Evening review" })

		const changedResponse = await PATCH(
			event(
				`http://test/api/automations/${created.id}`,
				{ method: "PATCH", body: { expected_revision: 1, enabled: false } },
				created.id,
			),
		)
		const changed = (await changedResponse.json()) as { revision: number; enabled: boolean }
		expect(changed).toEqual(expect.objectContaining({ revision: 2, enabled: false }))

		const begun = store.beginRun(created.id, "time:2026-08-28T21:00", { source: "scheduler" }, 10_000)
		expect(begun).toBeNull()
		store.updateRule(created.id, { enabled: true }, 2, 11_000)
		const run = store.beginRun(created.id, "time:2026-08-28T21:00", { source: "scheduler" }, 12_000)!.run
		const runsResponse = GET_RUNS(event(`http://test/api/automations/${created.id}/runs?limit=10`, {}, created.id))
		expect(await runsResponse.json()).toEqual({
			runs: [expect.objectContaining({ id: run.id, trigger_event_id: "time:2026-08-28T21:00" })],
		})

		const archivedResponse = DELETE(
			event(`http://test/api/automations/${created.id}?expected_revision=3`, {}, created.id),
		)
		const archived = (await archivedResponse.json()) as { revision: number; archived_at: number | null }
		expect(archived.revision).toBe(4)
		expect(archived.archived_at).toEqual(expect.any(Number))

		const restoreResponse = await RESTORE(
			event(
				`http://test/api/automations/${created.id}/restore`,
				{ method: "POST", body: { expected_revision: 4 } },
				created.id,
			),
		)
		expect(await restoreResponse.json()).toMatchObject({ revision: 5, archived_at: null })
	})

	it("returns specific validation, missing-resource, and conflict statuses", async () => {
		expect(() => GET(event("http://test/api/automations?archived=maybe"))).toThrow(
			expect.objectContaining({ status: 400 }),
		)
		await expect(
			POST(
				event("http://test/api/automations", {
					method: "POST",
					body: { name: "Broken", trigger: { kind: "unknown" }, action: { kind: "record" } },
				}),
			),
		).rejects.toEqual(expect.objectContaining({ status: 400 }))

		expect(() =>
			GET_ONE(
				event(
					"http://test/api/automations/00000000-0000-4000-8000-000000000000",
					{},
					"00000000-0000-4000-8000-000000000000",
				),
			),
		).toThrow(expect.objectContaining({ status: 404 }))

		const response = await POST(
			event("http://test/api/automations", {
				method: "POST",
				body: {
					name: "Observe chat",
					trigger: { kind: "clara", eventTypes: ["chat.completed"] },
					action: { kind: "record" },
					authority: "observation",
				},
			}),
		)
		const created = (await response.json()) as { id: string }
		await PATCH(
			event(
				`http://test/api/automations/${created.id}`,
				{ method: "PATCH", body: { expected_revision: 1, enabled: false } },
				created.id,
			),
		)
		await expect(
			PATCH(
				event(
					`http://test/api/automations/${created.id}`,
					{ method: "PATCH", body: { expected_revision: 1, enabled: true } },
					created.id,
				),
			),
		).rejects.toEqual(expect.objectContaining({ status: 409 }))
	})

	it("lists, approves, denies, and cancels open runs without accepting authority from the request", async () => {
		const deviceId = app.registerDevice("phone-public-key", "Nothing Phone", "user-1")!
		const confirmation = store.createRule(
			{
				name: "Prepare a message",
				devicePubkey: "phone-public-key",
				trigger: { kind: "clara", eventTypes: ["chat.finished"] },
				action: {
					kind: "phone_command",
					request: { kind: "message_compose", recipient: "+30123456789", body: "On my way" },
				},
				authority: "confirmation",
			},
			1_000,
		)
		const confirmationRun = store.beginRun(confirmation.id, "chat:one", {}, 2_000)!.run

		const openResponse = GET_OPEN_RUNS(event(`http://test/api/automations/runs?device_id=${deviceId}&limit=10`))
		expect(await openResponse.json()).toEqual({
			runs: [
				expect.objectContaining({
					id: confirmationRun.id,
					rule_id: confirmation.id,
					device_id: deviceId,
					device_scoped: true,
					device_available: true,
					status: "pending_confirmation",
				}),
			],
		})

		const approvedResponse = await APPROVE_RUN(
			event(
				`http://test/api/automations/runs/${confirmationRun.id}/approve`,
				{ method: "POST", body: {} },
				confirmationRun.id,
			),
		)
		const approved = (await approvedResponse.json()) as {
			id: string
			status: string
			result: { approval: { by: string; at: number }; delivery: string }
		}
		expect(approved).toMatchObject({
			id: confirmationRun.id,
			status: "pending_execution",
			result: {
				approval: { by: "user:user-1:web" },
				delivery: "phone_device_command",
			},
		})
		expect(approved.result.approval.at).toEqual(expect.any(Number))

		const cancelledResponse = await CANCEL_RUN(
			event(
				`http://test/api/automations/runs/${confirmationRun.id}/cancel`,
				{ method: "POST", body: {} },
				confirmationRun.id,
			),
		)
		const cancelled = (await cancelledResponse.json()) as {
			status: string
			result: { cancellation: { by: string; at: number } }
		}
		expect(cancelled).toMatchObject({
			status: "cancelled",
			result: { cancellation: { by: "user:user-1:web" } },
		})
		expect(cancelled.result.cancellation.at).toEqual(expect.any(Number))

		const preparation = store.createRule(
			{
				name: "Draft a notice",
				trigger: { kind: "clara", eventTypes: ["chat.finished"] },
				action: { kind: "notify", title: "Draft", body: "Review me" },
				authority: "preparation",
			},
			3_000,
		)
		const preparedRun = store.beginRun(preparation.id, "chat:two", {}, 4_000)!.run
		const deniedResponse = await DENY_RUN(
			event(
				`http://test/api/automations/runs/${preparedRun.id}/deny`,
				{ method: "POST", body: {} },
				preparedRun.id,
			),
		)
		const denied = (await deniedResponse.json()) as {
			status: string
			result: { denial: { by: string; at: number } }
		}
		expect(denied).toMatchObject({
			status: "denied",
			result: { denial: { by: "user:user-1:web" } },
		})
		expect(denied.result.denial.at).toEqual(expect.any(Number))

		await expect(
			APPROVE_RUN(
				event(
					`http://test/api/automations/runs/${preparedRun.id}/approve`,
					{ method: "POST", body: {} },
					preparedRun.id,
				),
			),
		).rejects.toEqual(expect.objectContaining({ status: 409 }))
		await expect(
			DENY_RUN(
				event(
					`http://test/api/automations/runs/${preparedRun.id}/deny`,
					{ method: "POST", body: { actor: "automation" } },
					preparedRun.id,
				),
			),
		).rejects.toEqual(expect.objectContaining({ status: 400 }))
	})
})

function event(url: string, options: { method?: string; body?: unknown } = {}, id = ""): RequestEvent {
	return {
		url: new URL(url),
		params: id ? { id } : {},
		request: new Request(url, {
			method: options.method ?? "GET",
			headers: options.body === undefined ? undefined : { "Content-Type": "application/json" },
			body: options.body === undefined ? undefined : JSON.stringify(options.body),
		}),
		locals: { userId: "user-1" },
		cookies: {
			get: () => undefined,
			set: () => undefined,
			delete: () => undefined,
		},
	}
}
