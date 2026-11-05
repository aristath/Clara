import { describe, expect, it } from "vitest"
import { defaultToolPermissions, toolPermissionFor, normalizeToolPermissions } from "@clara/shared"

describe("tool permissions", () => {
	it("allows tools by default and treats denies as explicit exceptions", () => {
		const permissions = defaultToolPermissions()

		expect(toolPermissionFor({ toolPermissions: permissions }, "chat", "run_shell")).toBe("allow")
	})

	it("preserves explicit tool overrides", () => {
		const permissions = normalizeToolPermissions({
			profiles: {
				chat: {
					default: "allow",
					tools: { run_shell: "deny" },
				},
			},
		})

		expect(toolPermissionFor({ toolPermissions: permissions }, "chat", "run_shell")).toBe("deny")
		expect(toolPermissionFor({ toolPermissions: permissions }, "chat", "read_file")).toBe("allow")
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

		expect(toolPermissionFor({ toolPermissions: permissions }, "chat", "run_shell")).toBe("allow")
		expect(toolPermissionFor({ toolPermissions: permissions }, "playbooks", "run_shell")).toBe("allow")
	})

	it("drops the obsolete autonomy profile because scheduled turns use chat permissions", () => {
		const permissions = normalizeToolPermissions({
			profiles: {
				chat: { default: "allow", tools: {} },
				autonomy: { default: "deny", tools: { run_shell: "deny" } },
			},
		})

		expect((permissions.profiles as Record<string, unknown>).autonomy).toBeUndefined()
	})
})
