import { testAutomationStore as createAutomationStore } from "$lib/server/automations/test-support"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import type { Database as DatabaseType } from "better-sqlite3"
import { createUserStateDb } from "$lib/server/core/user-db"
import { type AutomationRuleInput, type AutomationStore } from "./store"
import {
	approveAndExecuteAutomationRun,
	cancelAutomationRun,
	denyAutomationRun,
	evaluateAutomationEvent,
	renderAutomationTemplate,
	type AutomationActionDependencies,
	type AutomationEvent,
} from "./evaluator"
import { claimAutomationLocalExecution } from "./local-grants"

const DEVICE = "phone-device-a"
const OTHER_DEVICE = "phone-device-b"
const RULE_ID = "11111111-1111-4111-8111-111111111111"
const SECOND_RULE_ID = "22222222-2222-4222-8222-222222222222"
const PLACE_ID = "33333333-3333-4333-8333-333333333333"
const COMMAND_ID = "44444444-4444-4444-8444-444444444444"

let db: DatabaseType
let store: AutomationStore
let notificationId: number
let todoId: number
let notices: Parameters<AutomationActionDependencies["notify"]>[0][]
let todos: Parameters<AutomationActionDependencies["createTodo"]>[0][]
let todoContexts: Parameters<AutomationActionDependencies["createTodo"]>[1][]
let questions: Parameters<AutomationActionDependencies["askClara"]>[0][]
let phoneCommands: Parameters<AutomationActionDependencies["queuePhoneCommand"]>[0][]
let cancelledPhoneCommands: string[]
let deps: AutomationActionDependencies

function rule(input: Partial<AutomationRuleInput> = {}): AutomationRuleInput {
	return {
		id: RULE_ID,
		name: "Automation",
		trigger: { kind: "clara", eventTypes: ["chat.finished"] },
		action: { kind: "notify", title: "Done", body: "{{message}}" },
		authority: "execution",
		...input,
	}
}

function event(input: Partial<AutomationEvent> = {}): AutomationEvent {
	return {
		id: "event-1",
		kind: "clara",
		occurredAt: 10_000,
		payload: { eventType: "chat.finished", message: "Chat finished" },
		...input,
	}
}

describe("governed automation evaluator", () => {
	beforeEach(() => {
		db = createUserStateDb(":memory:").db
		store = createAutomationStore(db)
		notificationId = 40
		todoId = 90
		notices = []
		todos = []
		todoContexts = []
		questions = []
		phoneCommands = []
		cancelledPhoneCommands = []
		deps = {
			store,
			now: () => 20_000,
			notify: (input) => {
				notices.push(input)
				return ++notificationId
			},
			createTodo: (input, context) => {
				todos.push(input)
				todoContexts.push(context)
				return { id: ++todoId }
			},
			askClara: (input) => {
				questions.push(input)
				return Promise.resolve("Clara's bounded answer")
			},
			queuePhoneCommand: (input) => {
				phoneCommands.push(input)
				return {
					id: COMMAND_ID,
					status: "pending_execution",
					confirmation_policy: "preauthorized",
					expires_at: 3_620_000,
				}
			},
			cancelPhoneCommand: (id) => {
				cancelledPhoneCommands.push(id)
				return true
			},
		}
	})

	afterEach(() => db.close())

	it("matches every trigger family and enforces their typed filters", async () => {
		const cases: { trigger: AutomationRuleInput["trigger"]; event: AutomationEvent }[] = [
			{
				trigger: {
					kind: "calendar",
					event: "starting",
					minutesBefore: 15,
					query: "DENTIST",
					calendarIds: ["work"],
				},
				event: event({
					kind: "calendar",
					payload: { event: "starting", minutesBefore: 15, calendarId: "WORK", title: "Dentist appointment" },
				}),
			},
			{
				trigger: { kind: "todo", event: "due", minutesBefore: 30, todoId: 9, tags: ["Calls"] },
				event: event({
					kind: "todo",
					payload: { event: "due", minutesBefore: 30, todoId: 9, tags: ["calls", "home"] },
				}),
			},
			{
				trigger: {
					kind: "notification",
					event: "posted",
					packageNames: ["com.example.messages"],
					channelIds: ["family"],
					categories: ["message"],
					query: "arrived",
				},
				event: event({
					kind: "notification",
					devicePubkey: DEVICE,
					payload: {
						event: "posted",
						packageName: "COM.EXAMPLE.MESSAGES",
						channelId: "FAMILY",
						category: "MESSAGE",
						text: "I arrived safely",
					},
				}),
			},
			{
				trigger: { kind: "location", transition: "enter", placeId: PLACE_ID },
				event: event({
					kind: "location",
					devicePubkey: DEVICE,
					payload: { transition: "enter", placeId: PLACE_ID },
				}),
			},
			{
				trigger: { kind: "activity", transition: "enter", activities: ["walking", "cycling"] },
				event: event({
					kind: "activity",
					devicePubkey: DEVICE,
					payload: { transition: "enter", activity: "CYCLING" },
				}),
			},
			{
				trigger: { kind: "charging", state: "connected", batteryPercent: 40 },
				event: event({
					kind: "charging",
					devicePubkey: DEVICE,
					payload: { state: "connected", batteryPercent: 22 },
				}),
			},
			{
				trigger: { kind: "connectivity", state: "online", networkTypes: ["wifi"] },
				event: event({
					kind: "connectivity",
					devicePubkey: DEVICE,
					payload: { state: "online", networkType: "WIFI" },
				}),
			},
			{
				trigger: { kind: "health", event: "created", recordTypes: ["steps"] },
				event: event({
					kind: "health",
					devicePubkey: DEVICE,
					payload: { event: "created", recordType: "STEPS" },
				}),
			},
			{
				trigger: { kind: "clara", eventTypes: ["chat.finished"] },
				event: event(),
			},
		]

		for (const [index, item] of cases.entries()) {
			const id = `${String(index + 1).padStart(8, "0")}-0000-4000-8000-000000000001`
			store.createRule(
				rule({
					id,
					trigger: item.trigger,
					devicePubkey: [
						"notification",
						"location",
						"activity",
						"charging",
						"connectivity",
						"health",
					].includes(item.trigger.kind)
						? DEVICE
						: null,
				}),
				1_000 + index,
			)
			const result = await evaluateAutomationEvent({ ...item.event, id: `event-${index}` }, deps)
			expect(result.matchedRuleIds, item.trigger.kind).toContain(id)
		}
	})

	it("leaves an actively delegated device rule exclusively to Android", async () => {
		const delegated = store.createRule(
			rule({
				devicePubkey: DEVICE,
				trigger: { kind: "charging", state: "connected" },
				action: { kind: "notify", title: "Connected", body: "Charging" },
			}),
			10_000,
		)
		claimAutomationLocalExecution(
			{ id: delegated.id, expected_revision: delegated.revision },
			DEVICE,
			store,
			11_000,
			"55555555-5555-4555-8555-555555555555",
		)

		const evaluated = await evaluateAutomationEvent(
			event({ kind: "charging", devicePubkey: DEVICE, payload: { state: "connected" } }),
			deps,
		)
		expect(evaluated).toEqual({ eventId: "event-1", matchedRuleIds: [], runs: [] })
		expect(notices).toEqual([])
	})

	it("targets time events to one rule and prevents replays, cross-device events, and lineage cycles", async () => {
		store.createRule(
			rule({
				trigger: {
					kind: "time",
					at: { year: 2026, month: 8, day: 28, hour: 9, timeZone: "Europe/Athens" },
				},
			}),
			1_000,
		)
		store.createRule(rule({ id: SECOND_RULE_ID }), 1_000)

		const first = await evaluateAutomationEvent(
			event({ kind: "time", targetRuleId: RULE_ID, payload: { scheduledFor: 10_000 } }),
			deps,
		)
		expect(first.matchedRuleIds).toEqual([RULE_ID])
		expect(first.runs).toHaveLength(1)
		expect(notices).toHaveLength(1)

		const replay = await evaluateAutomationEvent(
			event({ kind: "time", targetRuleId: RULE_ID, payload: { scheduledFor: 10_000 } }),
			deps,
		)
		expect(replay.runs[0]).toMatchObject({ id: first.runs[0]?.id })
		expect(notices).toHaveLength(1)

		store.createRule(
			rule({
				id: "44444444-4444-4444-8444-444444444444",
				devicePubkey: DEVICE,
				trigger: { kind: "notification", event: "posted" },
			}),
			1_000,
		)
		expect(
			(
				await evaluateAutomationEvent(
					event({ kind: "notification", devicePubkey: OTHER_DEVICE, payload: { event: "posted" } }),
					deps,
				)
			).matchedRuleIds,
		).toEqual([])
		expect(
			(await evaluateAutomationEvent(event({ id: "targeted-clara", targetRuleId: SECOND_RULE_ID }), deps))
				.matchedRuleIds,
		).toEqual([SECOND_RULE_ID])
		expect(
			(await evaluateAutomationEvent(event({ lineageRuleIds: [SECOND_RULE_ID] }), deps)).matchedRuleIds,
		).toEqual([])
	})

	it("records observations without side effects and delivers recommendations", async () => {
		store.createRule(rule({ action: { kind: "record" }, authority: "observation" }), 1_000)
		const observed = await evaluateAutomationEvent(event(), deps)
		expect(observed.runs[0]).toMatchObject({ status: "observed", completedAt: 20_000 })
		expect(notices).toEqual([])

		store.createRule(
			rule({
				id: SECOND_RULE_ID,
				name: "Ask safely",
				action: { kind: "ask_clara", prompt: "Summarize this event." },
				authority: "recommendation",
			}),
			1_000,
		)
		const recommended = await evaluateAutomationEvent(event({ id: "event-2" }), deps)
		expect(questions).toHaveLength(1)
		expect(questions[0]?.prompt).toBe("Summarize this event.")
		expect(questions[0]?.event.payload.message).toBe("Chat finished")
		expect(notices).toHaveLength(1)
		expect(notices[0]).toMatchObject({
			kind: "proactive",
			title: "Ask safely",
			body: "Clara's bounded answer",
			destination: "AUTOMATION",
		})
		expect(recommended.runs.find((run) => run.ruleId === SECOND_RULE_ID)).toMatchObject({
			status: "recommended",
			completedAt: 20_000,
			result: { response: "Clara's bounded answer", notificationId: 41 },
		})
	})

	it("prepares a reviewable action, requires approval, and executes the immutable snapshot once", async () => {
		store.createRule(
			rule({
				name: "Create follow-up",
				action: {
					kind: "todo_create",
					title: "Follow up: {{message}}",
					description: "From {{event.eventType}}",
					tags: ["automation"],
				},
				authority: "confirmation",
			}),
			1_000,
		)

		const pending = (await evaluateAutomationEvent(event(), deps)).runs[0]
		if (!pending) throw new Error("expected pending automation run")
		expect(pending).toMatchObject({
			status: "pending_confirmation",
			result: {
				preview: {
					kind: "todo_create",
					title: "Follow up: Chat finished",
					description: "From chat.finished",
					tags: ["automation"],
				},
				reviewNotificationId: 41,
			},
		})
		expect(todos).toEqual([])

		store.updateRule(RULE_ID, { action: { kind: "todo_create", title: "Changed later" } }, 1, 21_000)
		const completed = await approveAndExecuteAutomationRun(pending.id, "user:user-1:web", deps)
		expect(todos).toHaveLength(1)
		expect(todos[0]).toMatchObject({
			title: "Follow up: Chat finished",
			description: "From chat.finished",
			tags: ["automation"],
		})
		expect(todos[0]?.metadata).toMatchObject({ automationRuleId: RULE_ID, automationRunId: pending.id })
		expect(todoContexts).toEqual([{ automationLineage: [RULE_ID] }])
		expect(completed).toMatchObject({
			status: "executed",
			result: {
				approval: { by: "user:user-1:web", at: 20_000 },
				todoId: 91,
			},
		})
		await expect(approveAndExecuteAutomationRun(pending.id, "user:user-1:web", deps)).rejects.toThrow(
			"automation_run_not_approvable",
		)
	})

	it("queues one attributed phone command and leaves the automation pending until its result", async () => {
		store.createRule(
			rule({
				devicePubkey: DEVICE,
				action: { kind: "phone_command", request: { kind: "flashlight_set", enabled: true } },
				authority: "execution",
			}),
			1_000,
		)
		const run = (await evaluateAutomationEvent(event(), deps)).runs[0]
		expect(run).toMatchObject({
			devicePubkey: DEVICE,
			status: "pending_execution",
			result: {
				delivery: "phone_device_command",
				commandId: COMMAND_ID,
				commandKind: "flashlight_set",
				commandStatus: "pending_execution",
				confirmationPolicy: "preauthorized",
				commandExpiresAt: 3_620_000,
			},
		})
		expect(phoneCommands).toEqual([
			expect.objectContaining({
				devicePubkey: DEVICE,
				kind: "flashlight_set",
				payload: { enabled: true },
				runId: run?.id,
				ruleId: RULE_ID,
			}),
		])
	})

	it("denies open runs with an auditable actor and never performs their action", async () => {
		store.createRule(rule({ authority: "preparation" }), 1_000)
		const run = (await evaluateAutomationEvent(event(), deps)).runs[0]
		if (!run) throw new Error("expected pending automation run")
		const denied = denyAutomationRun(run.id, "user:user-1:android", deps)
		expect(denied).toMatchObject({
			status: "denied",
			completedAt: 20_000,
			result: { denial: { by: "user:user-1:android", at: 20_000 } },
		})
	})

	it("cancels a pending phone execution before Android can acknowledge it", async () => {
		store.createRule(
			rule({
				devicePubkey: DEVICE,
				action: { kind: "phone_command", request: { kind: "flashlight_set", enabled: true } },
				authority: "execution",
			}),
			1_000,
		)
		const run = (await evaluateAutomationEvent(event(), deps)).runs[0]
		if (!run) throw new Error("expected pending automation run")
		const cancelled = cancelAutomationRun(run.id, "user:user-1:web", deps)
		expect(cancelled).toMatchObject({
			status: "cancelled",
			completedAt: 20_000,
			result: { cancellation: { by: "user:user-1:web", at: 20_000 } },
		})
		expect(cancelledPhoneCommands).toEqual([COMMAND_ID])
	})

	it("settles action failures and sends a device-scoped problem notice", async () => {
		store.createRule(
			rule({
				devicePubkey: DEVICE,
				trigger: { kind: "notification", event: "posted" },
				action: { kind: "todo_create", title: "Broken" },
			}),
			1_000,
		)
		deps.createTodo = () => Promise.reject(new Error("database unavailable"))
		const result = await evaluateAutomationEvent(
			event({ kind: "notification", devicePubkey: DEVICE, payload: { event: "posted" } }),
			deps,
		)
		expect(result.runs[0]).toMatchObject({ status: "failed", error: "database unavailable" })
		expect(notices).toHaveLength(1)
		expect(notices[0]).toMatchObject({
			kind: "problem",
			devicePubkey: DEVICE,
			title: "Automation failed",
			body: "Automation: database unavailable",
		})
	})

	it("renders only bounded scalar event fields and leaves unknown placeholders visible", () => {
		expect(
			renderAutomationTemplate("{{rule.name}} — {{title}} / {{event.count}} / {{missing}}", {
				ruleName: "Morning",
				event: event({ payload: { title: "Hello", count: 3, nested: { secret: true } } }),
			}),
		).toBe("Morning — Hello / 3 / {{missing}}")
	})

	it("rejects malformed envelopes and stops at the maximum trusted lineage depth", async () => {
		store.createRule(rule(), 1_000)
		await expect(evaluateAutomationEvent(event({ id: "" }), deps)).rejects.toThrow("automation_event_id_invalid")
		await expect(evaluateAutomationEvent(event({ kind: "time" }), deps)).rejects.toThrow(
			"automation_time_target_required",
		)
		const lineage = Array.from(
			{ length: 8 },
			(_, index) => `${String(index + 10).padStart(8, "0")}-0000-4000-8000-000000000001`,
		)
		expect((await evaluateAutomationEvent(event({ lineageRuleIds: lineage }), deps)).matchedRuleIds).toEqual([])
	})
})
