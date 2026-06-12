import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { emitActivity, resetActivityForTests } from "../observability/activity"
import { avatarRuleValueAt } from "@clara/shared"
import { startAvatarExpressionController, stopAvatarExpressionControllerForTests } from "./controller"
import type { AvatarExpressionRule, AvatarStatus, AvatarValue } from "$lib/types/avatar"

const mockState = vi.hoisted(() => {
	const liveStatus: AvatarStatus = { expression: "idle", value: 0, revision: 1 }
	return {
		rules: [] as AvatarExpressionRule[],
		liveStatus,
		revision: 1,
		getAvatarStatus: vi.fn(),
		setAvatarExpression: vi.fn(),
	}
})

vi.mock("./rules", () => ({
	loadAvatarRules: () => mockState.rules,
}))

vi.mock("./client", () => ({
	getAvatarStatus: mockState.getAvatarStatus,
	setAvatarExpression: mockState.setAvatarExpression,
}))

beforeEach(() => {
	resetActivityForTests()
	mockState.rules = []
	mockState.revision = 1
	mockState.liveStatus = { expression: "idle", value: 0, revision: 1 }
	mockState.getAvatarStatus.mockImplementation(() => Promise.resolve(mockState.liveStatus))
	mockState.setAvatarExpression.mockImplementation((expression: string, value: AvatarValue) => {
		mockState.liveStatus = { expression, value, revision: ++mockState.revision }
		return Promise.resolve(mockState.liveStatus)
	})
	startAvatarExpressionController()
})

afterEach(() => {
	stopAvatarExpressionControllerForTests()
	resetActivityForTests()
	vi.clearAllMocks()
})

describe("avatar expression controller", () => {
	it("ramps a fixed expression value over time", () => {
		const rule = ruleWith({
			rangeMin: 0.35,
			rangeMax: 0.35,
			finalRangeMin: 1,
			finalRangeMax: 1,
			rampTimeSeconds: 60,
		})

		expect(avatarRuleValueAt(rule, 0)).toBe(0.35)
		expect(avatarRuleValueAt(rule, 20_000)).toBe(0.567)
		expect(avatarRuleValueAt(rule, 60_000)).toBe(1)
		expect(avatarRuleValueAt(rule, 90_000)).toBe(1)
	})

	it("ramps ranges as one unified model", () => {
		const rule = ruleWith({
			rangeMin: 0.2,
			rangeMax: 0.4,
			finalRangeMin: 0.6,
			finalRangeMax: 0.8,
			rampTimeSeconds: 30,
		})

		expect(avatarRuleValueAt(rule, 15_000)).toEqual([0.4, 0.6])
		expect(avatarRuleValueAt(rule, 30_000)).toEqual([0.6, 0.8])
	})

	it("treats a zero-second ramp as the final value", () => {
		const rule = ruleWith({
			rangeMin: 0.1,
			rangeMax: 0.1,
			finalRangeMin: 0.7,
			finalRangeMax: 0.7,
			rampTimeSeconds: 0,
		})

		expect(avatarRuleValueAt(rule, 0)).toBe(0.7)
	})

	it("keeps the highest-priority matching rule as the visible expression", async () => {
		mockState.rules = [
			ruleWith({ id: "generic", eventType: "tool.call.started", expression: "working", priority: 10 }),
			ruleWith({
				id: "specific",
				eventType: "tool.call.started",
				filter: { toolName: "read_url" },
				expression: "searching",
				priority: 50,
			}),
		]

		emitActivity({ type: "tool.call.started", runId: "r1", requestIndex: 1, toolCallId: "t1", name: "read_url" })

		await vi.waitFor(() => expect(mockState.setAvatarExpression).toHaveBeenCalledTimes(2))
		expect(mockState.setAvatarExpression).toHaveBeenLastCalledWith("searching", 0.4)
	})

	it("restores to the pre-rule avatar after nested LLM states finish", async () => {
		mockState.liveStatus = { expression: "warm", value: 0.2, revision: 1 }
		mockState.rules = [
			ruleWith({ id: "thinking", eventType: "llm.request.started", expression: "thinking", priority: 20 }),
			ruleWith({ id: "answering", eventType: "llm.first_token", expression: "responding", priority: 40 }),
		]

		emitActivity({ type: "llm.request.started", runId: "r1", requestIndex: 1 })
		await vi.waitFor(() => expect(mockState.setAvatarExpression).toHaveBeenLastCalledWith("thinking", 0.4))

		emitActivity({ type: "llm.first_token", runId: "r1", requestIndex: 1, channel: "content" })
		await vi.waitFor(() => expect(mockState.setAvatarExpression).toHaveBeenLastCalledWith("responding", 0.4))

		emitActivity({ type: "llm.request.finished", runId: "r1", requestIndex: 1 })
		await vi.waitFor(() => expect(mockState.setAvatarExpression).toHaveBeenLastCalledWith("warm", 0.2))
	})

	it("does not restore over an external avatar change", async () => {
		mockState.rules = [
			ruleWith({ id: "thinking", eventType: "llm.request.started", expression: "thinking", priority: 20 }),
		]

		emitActivity({ type: "llm.request.started", runId: "r1", requestIndex: 1 })
		await vi.waitFor(() => expect(mockState.setAvatarExpression).toHaveBeenLastCalledWith("thinking", 0.4))
		mockState.liveStatus = { expression: "happy", value: 0.9, revision: 100 }

		emitActivity({ type: "llm.request.finished", runId: "r1", requestIndex: 1 })
		await waitForMicrotasks()

		expect(mockState.setAvatarExpression).toHaveBeenCalledTimes(1)
		expect(mockState.liveStatus).toEqual({ expression: "happy", value: 0.9, revision: 100 })
	})

	it("restores immediately for one-shot rules with zero hold seconds", async () => {
		mockState.liveStatus = { expression: "warm", value: 0.2, revision: 1 }
		mockState.rules = [
			ruleWith({
				id: "tool-error",
				eventType: "tool.call.finished",
				filter: { errorOnly: true },
				expression: "concerned",
				holdSeconds: 0,
			}),
		]

		emitActivity({ type: "tool.call.finished", runId: "r1", requestIndex: 1, toolCallId: "t1", status: "error" })

		await vi.waitFor(() => expect(mockState.setAvatarExpression).toHaveBeenCalledTimes(2))
		expect(mockState.setAvatarExpression).toHaveBeenNthCalledWith(1, "concerned", 0.4)
		expect(mockState.setAvatarExpression).toHaveBeenNthCalledWith(2, "warm", 0.2)
	})

	it("holds one-shot rules indefinitely with negative-one hold seconds", async () => {
		mockState.liveStatus = { expression: "warm", value: 0.2, revision: 1 }
		mockState.rules = [
			ruleWith({
				id: "tool-error",
				eventType: "tool.call.finished",
				filter: { errorOnly: true },
				expression: "concerned",
				holdSeconds: -1,
			}),
		]

		emitActivity({ type: "tool.call.finished", runId: "r1", requestIndex: 1, toolCallId: "t1", status: "error" })
		await vi.waitFor(() => expect(mockState.setAvatarExpression).toHaveBeenCalledTimes(1))
		await waitForMicrotasks()

		expect(mockState.setAvatarExpression).toHaveBeenLastCalledWith("concerned", 0.4)
		expect(mockState.liveStatus).toEqual({ expression: "concerned", value: 0.4, revision: 2 })
	})
})

function ruleWith(overrides: Partial<AvatarExpressionRule>): AvatarExpressionRule {
	return {
		id: "rule-1",
		enabled: true,
		name: "Thinking",
		eventType: "llm.request.started",
		filter: {},
		expression: "thinking",
		rangeMin: 0.4,
		rangeMax: 0.4,
		finalRangeMin: 0.4,
		finalRangeMax: 0.4,
		rampTimeSeconds: 0,
		restore: "previous",
		holdSeconds: 0,
		priority: 0,
		updatedAt: 1,
		...overrides,
	}
}

async function waitForMicrotasks() {
	await Promise.resolve()
	await Promise.resolve()
}
