import { describe, expect, it } from "vitest"
import { normalizeToolPermissions, toolExposureFor, toolPermissionFor } from "./tool-permissions"
describe("shared tool exposure", () => {
	it("has one exposure choice while access remains independent for every profile", () => {
		const settings = {
			toolPermissions: normalizeToolPermissions({
				exposure: { mcp__example__lookup: "exposed", generate_image: "discoverable" },
				profiles: { chat: { default: "deny" }, playbooks: { default: "allow" } },
			}),
		}
		expect(toolExposureFor(settings, "mcp__example__lookup")).toBe("exposed")
		expect(toolExposureFor(settings, "generate_image")).toBe("discoverable")
		expect(toolPermissionFor(settings, "chat", "mcp__example__lookup")).toBe("deny")
		expect(toolPermissionFor(settings, "playbooks", "mcp__example__lookup")).toBe("allow")
		expect(toolExposureFor({}, "generate_image")).toBe("exposed")
		expect(toolExposureFor({}, "mcp__example__lookup")).toBe("discoverable")
	})
	it("normalizes a single map and removes per-profile exposure choices", () => {
		const value = normalizeToolPermissions({
			exposure: { " read_file ": "exposed", write_file: "allow" },
			profiles: { chat: { tools: { read_file: "deny" }, exposure: { other: "exposed" } } },
		})
		expect(value.exposure).toEqual({ read_file: "exposed" })
		expect(value.profiles.chat).not.toHaveProperty("exposure")
		expect(value.profiles.chat?.tools.read_file).toBe("deny")
		expect(normalizeToolPermissions(value)).toEqual(value)
	})
})
