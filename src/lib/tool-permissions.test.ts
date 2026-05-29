import { describe, expect, it } from "vitest"
import { defaultToolPermissions, isToolAllowed, normalizeToolPermissions } from "./tool-permissions"

describe("tool permissions", () => {
	it("allows tools by default and treats denies as explicit exceptions", () => {
		const permissions = defaultToolPermissions()

		expect(isToolAllowed({ toolPermissions: permissions }, "chat", "run_shell")).toBe(true)
		expect(isToolAllowed({ toolPermissions: permissions }, "tasks", "run_shell")).toBe(true)
		expect(isToolAllowed({ toolPermissions: permissions }, "tasks", "event_item_add")).toBe(true)
		expect(isToolAllowed({ toolPermissions: permissions }, "autonomy", "run_shell")).toBe(true)
		expect(isToolAllowed({ toolPermissions: permissions }, "autonomy", "avatar_set_expression")).toBe(true)
		expect(isToolAllowed({ toolPermissions: permissions }, "autonomy", "notify_user")).toBe(true)
	})

	it("preserves explicit tool overrides", () => {
		const permissions = normalizeToolPermissions({
			profiles: {
				chat: {
					default: "allow",
					tools: { run_shell: "deny" },
				},
				tasks: {
					default: "allow",
					tools: { event_item_add: "deny", event_item_change: "deny" },
				},
				autonomy: {
					default: "allow",
					tools: { run_shell: "deny", avatar_set_expression: "deny" },
				},
			},
		})

		expect(isToolAllowed({ toolPermissions: permissions }, "chat", "run_shell")).toBe(false)
		expect(isToolAllowed({ toolPermissions: permissions }, "chat", "read_file")).toBe(true)
		expect(isToolAllowed({ toolPermissions: permissions }, "tasks", "read_url")).toBe(true)
		expect(isToolAllowed({ toolPermissions: permissions }, "tasks", "event_item_add")).toBe(false)
		expect(isToolAllowed({ toolPermissions: permissions }, "tasks", "event_item_change")).toBe(false)
		expect(isToolAllowed({ toolPermissions: permissions }, "autonomy", "read_file")).toBe(true)
		expect(isToolAllowed({ toolPermissions: permissions }, "autonomy", "run_shell")).toBe(false)
		expect(isToolAllowed({ toolPermissions: permissions }, "autonomy", "avatar_set_expression")).toBe(false)
	})

	it("ignores malformed tool overrides instead of disabling tools", () => {
		const permissions = normalizeToolPermissions({
			profiles: {
				chat: {
					default: "allow",
					tools: { run_shell: "nope" },
				},
			},
		})

		expect(isToolAllowed({ toolPermissions: permissions }, "chat", "run_shell")).toBe(true)
		expect(isToolAllowed({ toolPermissions: permissions }, "tasks", "run_shell")).toBe(true)
	})

})
