// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest"
const mocks = vi.hoisted(() => ({ openPlaybook: vi.fn(), openChat: vi.fn(), configure: vi.fn() }))
vi.mock("./live-client", () => ({
	live: { openPlaybook: mocks.openPlaybook, openChat: mocks.openChat },
	configureLiveClient: mocks.configure,
}))
import { clara, configureClaraClient } from "./client"
afterEach(() => {
	configureClaraClient({ apiBaseUrl: "", routerBasePath: "" })
	vi.unstubAllGlobals()
	vi.clearAllMocks()
})
it("keeps playbook execution on finite HTTP and preserves reasoning effort before subscribing to its run", async () => {
	const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ playbookRunId: "run" })))
	vi.stubGlobal("fetch", fetcher)
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.close()
		},
	})
	mocks.openPlaybook.mockResolvedValue(body)
	configureClaraClient({ apiBaseUrl: "https://clara.example", routerBasePath: "/app" })
	expect(await clara.playbooks.startRun("p", { reasoning_effort: "high", inputs: { scene: "story" } })).toBe(body)
	const [url, options] = fetcher.mock.calls[0]
	expect(url).toBe("https://clara.example/api/playbooks/p/run")
	expect(options?.headers).toMatchObject({ Accept: "application/json", "X-Clara-Run-Receipt": "1" })
	expect(JSON.parse(options?.body as string)).toEqual({ reasoning_effort: "high", inputs: { scene: "story" } })
	expect(mocks.openPlaybook).toHaveBeenCalledWith("p", "run", undefined)
	expect(fetcher).toHaveBeenCalledOnce()
})
it("uses metadata discovery for reconnect and keeps chat reconnect on the shared transport", async () => {
	const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ playbookRunId: null })))
	vi.stubGlobal("fetch", fetcher)
	expect(await clara.playbooks.reconnectRun("p")).toBeNull()
	expect(mocks.openPlaybook).not.toHaveBeenCalled()
	expect(clara.chat.reconnect).toBe(mocks.openChat)
})
