import { expect, it } from "vitest"
import { validateDeviceSettings } from "./settings-unit.test-support"
const base = { llmBaseUrl: "http://localhost", llmApiKey: "local", defaultModel: "model", mcpServers: [] }
const wake = { enabled: true, phrase: "Clara", sessionId: "11111111-2222-3333-4444-555555555555", threshold: 0.1 }
it("validates a selected chat and strips a client-supplied listener owner", () => {
	expect(validateDeviceSettings({ ...base, wakeWord: { ...wake, userId: "another-user" } }).wakeWord).toEqual(wake)
})
it.each([
	{ sessionId: "" },
	{ sessionId: "invalid" },
	{ enabled: "true" },
	{ phrase: "" },
	{ phrase: "x\ncommand" },
	{ threshold: 0 },
	{ threshold: NaN },
])("rejects invalid wake settings before saving: %j", (override) => {
	expect(() => validateDeviceSettings({ ...base, wakeWord: { ...wake, ...override } })).toThrow()
})
