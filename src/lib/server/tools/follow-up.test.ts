import { expect, it } from "vitest"
import type { ToolPermissionProfileId } from "@clara/shared"
import { chatStore } from "../chat/file-store"
import { fixtureSession } from "../chat/file-test-support"
import { createRunToolExposure } from "../chat/tool-exposure"

it.each(["normal", "locked", "inner", "autonomy", "reminder", "worker"])(
	"discovers and retains native chat_follow_up only in eligible conversations: %s",
	async (kind) => {
		fixtureSession(chatStore(), kind)
		if (kind !== "normal")
			chatStore().update(kind, (chat) => {
				if (kind === "locked") chat.metadata.meta.privacy = { private: true }
				else
					chat.metadata.meta.system =
						kind === "inner"
							? { kind: "inner_thought", ownerUserId: "clara" }
							: kind === "worker"
								? { kind: "worker", jobId: "branch", ownerUserId: "user-1", profile: "chat" }
								: {
										kind: "autonomy",
										autonomyKind: kind === "reminder" ? "user" : "generic",
										ownerUserId: "user-1",
									}
			})
		const profile: ToolPermissionProfileId =
			kind === "inner" ? "inner_thought" : kind === "autonomy" ? "inner_autonomy" : "chat"
		const exposure = createRunToolExposure({
			toolContext: { sessionId: kind },
			permissionScope: { profile, sessionId: kind, settings: {} },
			mcpServers: [],
			mcpLease: {
				handles: () => [],
				states: () => [],
				ensureConnected: () => Promise.resolve(null),
				release: () => Promise.resolve(),
			},
		})
		const eligible = kind === "normal"
		expect(
			exposure.availableDefinitions!().some((d) => d.type === "function" && d.function.name === "chat_follow_up"),
		).toBe(eligible)
		const discovery = await exposure.execute("tools_list", { group: "chat" })
		expect(JSON.stringify(discovery).includes("chat_follow_up")).toBe(eligible)
		expect(exposure.visibleTools().some((d) => d.type === "function" && d.function.name === "chat_follow_up")).toBe(
			eligible,
		)
		exposure.completeStep!(["chat_follow_up"])
		expect(exposure.visibleTools().some((d) => d.type === "function" && d.function.name === "chat_follow_up")).toBe(
			eligible,
		)
		expect(exposure.inlineActionCorrection!("follow-up")).toBeUndefined()
	},
)
