// Predecessor schema and process-loss assertions, through actual native tools.
import { beforeEach, expect, it, vi } from "vitest"
import { domainQueryAsync } from "../core/domain-client"
import { randomUUID } from "node:crypto"
import { GoTransportError } from "../core/go-engine"
import { interceptTestCoreEffect, restartTestCoreOwner } from "../../../server/test-core-owner"
import { runWithUserContext } from "../core/users"
import { callTestTool as callBuiltinTool, settleTestTools } from "./native-tool-test-support"
import { getBuiltinToolCatalog, getBuiltinToolDefinitions } from "./registry"

let userId: string
beforeEach(async () => {
	userId = `automation-${randomUUID()}`
	// Establish this profile and its native tool host before fault injection,
	// as the predecessor's beforeEach established its disposable native store.
	await runWithUserContext(userId, async () => {
		expect(await callBuiltinTool("automation_query", {})).toMatchObject({ ok: true, data: { rules: [] } })
		await settleTestTools()
	})
})

it("registers and fully describes every automation tool", () => {
	const names = new Set([
		"automation_add",
		"automation_change",
		"automation_archive",
		"automation_query",
		"automation_history",
	])
	const definitions = getBuiltinToolDefinitions().flatMap((tool) =>
		tool.type === "function" && names.has(tool.function.name) ? [tool.function] : [],
	)
	expect(definitions).toHaveLength(names.size)
	for (const definition of definitions) {
		expect(definition.description?.trim()).toBeTruthy()
		for (const property of Object.values(definition.parameters?.properties ?? {}) as {
			description?: string
		}[]) {
			expect(property.description?.trim()).toBeTruthy()
		}
	}
	for (const item of getBuiltinToolCatalog().filter((item) => names.has(item.name))) {
		expect(item.category).toBe("Automations")
	}
})

it.each(["prepared", "published"])(
	"retains a %s native rule through lost replies and actual Core replacement",
	async (phase) =>
		runWithUserContext(userId, async () => {
			let lost = false
			let originalId: string | undefined
			interceptTestCoreEffect(async (request) => {
				if (request.action !== "domainObservations" || request.userId !== userId) return
				const next = (
					request.args as
						| {
								pending?: {
									op?: string
									savedValue?: { id: string }
									completed?: { result?: { data?: { rule?: { id: string } } } }
								}
						  }
						| undefined
				)?.pending
				if (
					!lost &&
					next?.op === "automation_add" &&
					(phase === "prepared" ? !!next?.savedValue : !!next.completed?.result?.data?.rule)
				) {
					originalId = next.savedValue?.id ?? next.completed?.result?.data?.rule?.id
					expect(originalId).toEqual(expect.any(String))
					lost = true
					if (phase === "published") {
						const changed = await domainQueryAsync({
							domain: "_test-http",
							user: String(request.userId),
							method: "PATCH",
							path: `/api/automations/${originalId}`,
							value: { expected_revision: 1, name: "A newer independent edit" },
						})
						expect(changed.status).toBe(200)
					}
					await restartTestCoreOwner()
					throw new GoTransportError("Accepted automation reply lost")
				}
			})
			try {
				const accepted = await callBuiltinTool("automation_add", {
					name: "Retained result",
					trigger: { kind: "clara", eventTypes: ["chat.finished"] },
					action: { kind: "record" },
					authority: "observation",
				})
				expect(lost).toBe(true)
				expect(accepted).toMatchObject({
					ok: true,
					data: { rule: { id: originalId, name: "Retained result", revision: 1 } },
				})
				const query = await callBuiltinTool("automation_query", {})
				expect(typeof query === "object" && query?.data?.rules).toEqual([
					expect.objectContaining({
						id: originalId,
						name: phase === "published" ? "A newer independent edit" : "Retained result",
					}),
				])
			} finally {
				interceptTestCoreEffect()
				vi.restoreAllMocks()
			}
		}),
)
