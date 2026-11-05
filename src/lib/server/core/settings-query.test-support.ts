import { vi } from "vitest"

export const settingsFault = { mode: "", publishAttempts: 0 }

// Lose actual owner replies at the connection boundary. Filesystem flush and
// native replacement are covered by the Go owner/recovery tests.
export async function installSettingsFault() {
	const { domainTransport } = await import("./domain-client.ts")
	const { GoTransportError } = await import("./go-engine.ts")
	const send = domainTransport.async
	vi.spyOn(domainTransport, "async").mockImplementation(async (input) => {
		if (input.domain !== "settings") return send(input)
		const publishing = input.op === "publish"
		if (publishing) settingsFault.publishAttempts++
		let mode = ""
		if (
			(publishing && ["directory-flush", "lost-reply"].includes(settingsFault.mode)) ||
			(input.op === "save-editor" && settingsFault.mode === "lost-prepare") ||
			(["before", "file-flush"].includes(settingsFault.mode) &&
				["save-device", "save-editor", "save-user", "write-device"].includes(String(input.op)))
		) {
			mode = settingsFault.mode
			settingsFault.mode = ""
		}
		if (mode === "before" || mode === "file-flush")
			return {
				error: mode === "before" ? "Simulated primary publication failure" : "Simulated flush failure",
				errno: -28,
				retryable: true,
			}
		const reply = await send(input)
		if (mode === "lost-reply" || mode === "lost-prepare") throw new GoTransportError("Owner reply lost")
		if (mode === "directory-flush")
			return { ...(reply as object), error: "Simulated flush failure", published: true, retryable: true }
		return reply
	})
}
