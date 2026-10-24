// @vitest-environment jsdom
import type { AutomationRule } from "@clara/shared"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { renderUi, type RenderResult } from "../../test/render"
import { automationSummary, AutomationRulesPanel, editorFromRule, editorStateToInput } from "./AutomationRulesPanel"
const { list, history, create, update, archive, restore, approveRun, denyRun, cancelRun } = vi.hoisted(() => ({
	list: vi.fn(),
	history: vi.fn(),
	create: vi.fn(),
	update: vi.fn(),
	archive: vi.fn(),
	restore: vi.fn(),
	approveRun: vi.fn(),
	denyRun: vi.fn(),
	cancelRun: vi.fn(),
}))
vi.mock("../../client", () => ({
	clara: {
		automations: { list, history, create, update, archive, restore, approveRun, denyRun, cancelRun },
	},
}))
const baseRule: AutomationRule = {
	id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
	name: "Morning reminder",
	enabled: true,
	trigger: {
		kind: "time",
		at: { year: 2026, month: 8, day: 29, hour: 8, minute: 30, timeZone: "Europe/Athens" },
		recurrence: { "@type": "RecurrenceRule", frequency: "daily" },
	},
	action: { kind: "notify", title: "Morning", body: "Review today's work." },
	authority: "confirmation",
	cooldown_minutes: 30,
	retention_days: 365,
	created_by: "user:user-1",
	created_at: 1,
	updated_at: 2,
	revision: 3,
	archived_at: null,
	last_fired_at: null,
}
describe("automation editor model", () => {
	it("round-trips a complete time rule without dropping advanced recurrence", () => {
		const input = editorStateToInput(editorFromRule(baseRule))
		expect(input).toEqual({
			name: "Morning reminder",
			enabled: true,
			authority: "confirmation",
			trigger: baseRule.trigger,
			action: baseRule.action,
			cooldown_minutes: 30,
			retention_days: 365,
		})
		expect(automationSummary(baseRule)).toBe("2026-08-29 08:30 → notify")
	})
})
describe("AutomationRulesPanel", () => {
	let view: RenderResult | null = null
	beforeEach(() => {
		list.mockResolvedValue({ automations: [baseRule] })
		history.mockResolvedValue({
			runs: [
				{
					id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
					trigger_event_id: "time:1",
					trigger_kind: "time",
					authority: "confirmation",
					status: "denied",
					created_at: 1,
					completed_at: 2,
					result: null,
					error: null,
				},
			],
		})
	})
	afterEach(() => {
		view?.unmount()
		view = null
		document.querySelectorAll(".mantine-Modal-root").forEach((node) => node.remove())
		vi.clearAllMocks()
	})
	it("renders a quiet rule row and expands bounded run history on demand", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
		view = await renderUi(
			<QueryClientProvider client={client}>
				<AutomationRulesPanel />
			</QueryClientProvider>,
		)
		await flush()
		const row = view.container.querySelector(".automation-rule-row")
		expect(row?.textContent).toContain("Morning reminder")
		expect(row?.textContent).toContain("2026-08-29 08:30 → notify")
		expect(row?.querySelectorAll("button, input")).toHaveLength(5)
		expect(history).not.toHaveBeenCalled()
		click(row?.querySelector('button[aria-label="Run history for Morning reminder"]'))
		await flush()
		expect(history).toHaveBeenCalledWith(baseRule.id)
		expect(row?.textContent).toContain("denied")
	})
	it("shows a readable pending preview and makes the user's decision auditable", async () => {
		history.mockResolvedValue({
			runs: [
				{
					id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
					rule_id: baseRule.id,
					rule_name: baseRule.name,
					rule_revision: 3,
					trigger_event_id: "time:1",
					trigger_kind: "time",
					authority: "confirmation",
					status: "pending_confirmation",
					created_at: 1,
					completed_at: null,
					result: { preview: { kind: "todo_create", title: "Call the dentist" } },
					error: null,
				},
			],
		})
		approveRun.mockResolvedValue({ status: "executed", error: null })
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
		view = await renderUi(
			<QueryClientProvider client={client}>
				<AutomationRulesPanel />
			</QueryClientProvider>,
		)
		await flush()
		click(view.container.querySelector('button[aria-label="Run history for Morning reminder"]'))
		await flush()
		expect(view.container.textContent).toContain("Create todo “Call the dentist”")
		click(buttonWithText(view.container, "Approve"))
		await flush()
		expect(approveRun).toHaveBeenCalledWith("cccccccc-cccc-4ccc-8ccc-cccccccccccc")
		expect(view.container.textContent).toContain("Automation approved")
		denyRun.mockResolvedValue({ status: "denied", error: null })
		click(buttonWithText(view.container, "Deny"))
		await flush()
		expect(denyRun).toHaveBeenCalledWith("cccccccc-cccc-4ccc-8ccc-cccccccccccc")
		expect(view.container.textContent).toContain("Automation denied")
	})
	it("offers cancellation while a device action is still pending", async () => {
		history.mockResolvedValue({
			runs: [
				{
					id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
					rule_id: baseRule.id,
					rule_name: baseRule.name,
					rule_revision: 3,
					trigger_event_id: "time:1",
					trigger_kind: "time",
					authority: "execution",
					status: "pending_execution",
					created_at: 1,
					completed_at: null,
					result: null,
					error: null,
				},
			],
		})
		cancelRun.mockResolvedValue({ status: "cancelled", error: null })
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
		view = await renderUi(
			<QueryClientProvider client={client}>
				<AutomationRulesPanel />
			</QueryClientProvider>,
		)
		await flush()
		click(view.container.querySelector('button[aria-label="Run history for Morning reminder"]'))
		await flush()
		click(buttonWithText(view.container, "Cancel"))
		await flush()
		expect(cancelRun).toHaveBeenCalledWith("dddddddd-dddd-4ddd-8ddd-dddddddddddd")
		expect(view.container.textContent).toContain("Automation cancelled")
	})
})
function click(element: Element | null | undefined) {
	void act(() => element?.dispatchEvent(new MouseEvent("click", { bubbles: true })))
}
async function flush() {
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 30))
	})
}
function buttonWithText(container: HTMLElement, text: string): HTMLButtonElement | undefined {
	return [...container.querySelectorAll("button")].find((button) => button.textContent?.trim() === text)
}
