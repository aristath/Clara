import { expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({ query: vi.fn() }))
vi.mock("../core/domain-client", async (original) => ({
	...(await original<typeof import("../core/domain-client")>()),
	domainQueryAsync: mocks.query,
}))

import { startChatMessageQueue, stopChatMessageQueue } from "./message-queue"
import { startChatCompaction, stopChatCompaction } from "./compaction-service"

it.each([
	{ name: "queue", start: startChatMessageQueue, stop: stopChatMessageQueue, commands: ["start", "stop"] },
	{
		name: "compaction",
		start: () => {
			void startChatCompaction()
		},
		stop: stopChatCompaction,
		commands: ["start-compaction", "stop-compaction"],
	},
])("stops native $name even when its startup observation failed", async ({ start, stop, commands }) => {
	const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined)
	mocks.query
		.mockReset()
		.mockImplementation(({ command }: { command: string }) =>
			command === commands[0]
				? Promise.reject(new Error("Startup observation was lost after native admission"))
				: Promise.resolve({ result: null }),
		)
	try {
		void start()
		await expect(stop()).resolves.toBeUndefined()
		expect(mocks.query.mock.calls.map(([input]) => (input as { command: string }).command)).toEqual(commands)
		expect(warning).toHaveBeenCalledOnce()
	} finally {
		warning.mockRestore()
	}
})
