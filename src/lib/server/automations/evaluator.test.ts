import { testAutomationStore as createAutomationStore } from "$lib/server/automations/test-support"
import { beforeEach, describe, expect, it } from "vitest"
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

const RULE_ID = "11111111-1111-4111-8111-111111111111"
const SECOND_RULE_ID = "22222222-2222-4222-8222-222222222222"

let store: AutomationStore
let notificationId: number
let todoId: number
let notices: Parameters<AutomationActionDependencies["notify"]>[0][]
let todos: Parameters<AutomationActionDependencies["createTodo"]>[0][]
let todoContexts: Parameters<AutomationActionDependencies["createTodo"]>[1][]
let questions: Parameters<AutomationActionDependencies["askClara"]>[0][]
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
		store = createAutomationStore()
		notificationId = 40
		todoId = 90
		notices = []
		todos = []
		todoContexts = []
		questions = []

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
		}
	})

	it("matches every trigger family and enforces their typed filters", async () => {
		const cases: { trigger: AutomationRuleInput["trigger"]; event: AutomationEvent }[] = [
			{
				trigger: {
					kind: "calendar",
					event: "starting",
					minutesBefore: 15,
					query: "DENTIST",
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
				trigger: { kind: "clara", eventTypes: ["chat.finished"] },
				event: event(),
			},
		]

		for (const [index, item] of cases.entries()) {
			const id = `${String(index + 1).padStart(8, "0")}-0000-4000-8000-000000000001`
			await store.createRule(
				rule({
					id,
					trigger: item.trigger,
				}),
				1_000 + index,
			)
			const result = await evaluateAutomationEvent({ ...item.event, id: `event-${index}` }, deps)
			expect(result.matchedRuleIds, item.trigger.kind).toContain(id)
		}
	})

	it("targets time events to one rule and prevents replays, lineage cycles", async () => {
		await store.createRule(
			rule({
				trigger: {
					kind: "time",
					at: { year: 2026, month: 8, day: 28, hour: 9, timeZone: "Europe/Athens" },
				},
			}),
			1_000,
		)
		await store.createRule(rule({ id: SECOND_RULE_ID }), 1_000)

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

		expect(
			(await evaluateAutomationEvent(event({ id: "targeted-clara", targetRuleId: SECOND_RULE_ID }), deps))
				.matchedRuleIds,
		).toEqual([SECOND_RULE_ID])
		expect(
			(await evaluateAutomationEvent(event({ lineageRuleIds: [SECOND_RULE_ID] }), deps)).matchedRuleIds,
		).toEqual([])
	})

	it("records observations without side effects and delivers recommendations", async () => {
		await store.createRule(rule({ action: { kind: "record" }, authority: "observation" }), 1_000)
		const observed = await evaluateAutomationEvent(event(), deps)
		expect(observed.runs[0]).toMatchObject({ status: "observed", completedAt: 20_000 })
		expect(notices).toEqual([])

		await store.createRule(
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
			title: "Ask safely",
			body: "Clara's bounded answer",
		})
		expect(recommended.runs.find((run) => run.ruleId === SECOND_RULE_ID)).toMatchObject({
			status: "recommended",
			completedAt: 20_000,
			result: { response: "Clara's bounded answer", notificationId: 41 },
		})
	})

	it("prepares a reviewable action, requires approval, and executes the immutable snapshot once", async () => {
		await store.createRule(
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

		await store.updateRule(RULE_ID, { action: { kind: "todo_create", title: "Changed later" } }, 1, 21_000)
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

	it("denies open runs with an auditable actor and never performs their action", async () => {
		await store.createRule(rule({ authority: "preparation" }), 1_000)
		const run = (await evaluateAutomationEvent(event(), deps)).runs[0]
		if (!run) throw new Error("expected pending automation run")
		const denied = denyAutomationRun(run.id, "user:user-1:android", deps)
		expect(denied).toMatchObject({
			status: "denied",
			completedAt: 20_000,
			result: { denial: { by: "user:user-1:android", at: 20_000 } },
		})
	})

	it("cancels a prepared Core action before approval", async () => {
		await store.createRule(
			rule({
				action: { kind: "todo_create", title: "Do not create" },
				authority: "preparation",
			}),
			1_000,
		)
		const run = (await evaluateAutomationEvent(event(), deps)).runs[0]
		if (!run) throw new Error("expected pending automation run")
		const cancelled = cancelAutomationRun(` ${run.id.toUpperCase()} `, "user:user-1:web", deps)
		expect(cancelled).toMatchObject({
			id: run.id,
			status: "cancelled",
			completedAt: 20_000,
			result: { cancellation: { by: "user:user-1:web", at: 20_000 } },
		})
		expect(todos).toEqual([])
	})

	it("rejects cancellation of an executing action for every equivalent run ID", async () => {
		await store.createRule(rule(), 1_000)
		let started!: () => void
		let release!: () => void
		const entered = new Promise<void>((resolve) => (started = resolve))
		const waiting = new Promise<void>((resolve) => (release = resolve))
		deps.notify = async (input) => {
			notices.push(input)
			started()
			await waiting
			return ++notificationId
		}
		const work = evaluateAutomationEvent(event(), deps)
		await entered
		try {
			const run = store.listRuns(RULE_ID)[0]
			for (const id of [run.id, run.id.toUpperCase(), ` ${run.id} `, ` ${run.id.toUpperCase()} `]) {
				expect(() => cancelAutomationRun(id, "user:user-1:web", deps)).toThrow("automation_run_not_cancellable")
			}
			expect(store.getRun(run.id)?.status).toBe("pending_execution")
		} finally {
			release()
		}
		const result = await work
		expect(result.runs[0]?.status).toBe("executed")
		expect(notices).toHaveLength(1)
	})

	it("settles action failures and posts a problem notice", async () => {
		await store.createRule(
			rule({
				trigger: { kind: "clara", eventTypes: ["chat.finished"] },
				action: { kind: "todo_create", title: "Broken" },
			}),
			1_000,
		)
		deps.createTodo = () => Promise.reject(new Error("database unavailable"))
		const result = await evaluateAutomationEvent(event(), deps)
		expect(result.runs[0]).toMatchObject({ status: "failed", error: "database unavailable" })
		expect(notices).toHaveLength(1)
		expect(notices[0]).toMatchObject({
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
		await store.createRule(rule(), 1_000)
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
