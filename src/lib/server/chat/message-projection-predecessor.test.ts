import { expect, it, vi } from "vitest"
import { readFileSync } from "node:fs"
import * as shared from "@clara/shared"
import { toPlanningWireMessages, toWireMessages, toolMediaMessages, type IncomingChatMessage } from "./messages"
import { messageReference } from "./message-projection"
import { COMPACTED_CONTEXT, CONTEXT_SEGMENTS, type CompactSegment } from "./compact-view"

vi.mock("./assets", () => ({
	getAsset: (id: string) =>
		id === "absent"
			? null
			: {
					mimeType: id.endsWith("gif")
						? "image/gif"
						: id.endsWith("mp4")
							? "video/mp4"
							: id.endsWith("txt")
								? "text/plain"
								: "image/png",
				},
	getAssetLocalPath: (id: string) => `/assets/${id}`,
	getAssetDataUrl: (id: string) => {
		if (id === "missing") return Promise.reject(Object.assign(new Error("missing"), { code: "ASSET_NOT_FOUND" }))
		return Promise.resolve(`data:image/png;base64,${id}`)
	},
}))
interface Case {
	source: IncomingChatMessage
	options: Parameters<typeof toWireMessages>[1]
	segments?: CompactSegment[]
	compacted?: true
	tools: boolean
	planning: { json: string; references: unknown[] }
	wire: { json: string; references: unknown[] }
}
const fixture = JSON.parse(
	readFileSync("packages/chat-context/testdata/message-projection-predecessor.json", "utf8"),
) as { cases: Case[]; attachments: { assetId: string; alt?: string }[]; toolMedia: unknown }

it("matches 792 captured TypeScript projections and trusted references without mutating input", async () => {
	const capabilities = shared.modelCapabilitiesFor()
	for (const [index, sample] of fixture.cases.entries()) {
		const spy = vi.spyOn(shared, "modelCapabilitiesFor").mockReturnValue({ ...capabilities, tools: sample.tools })
		try {
			const source = {
				...sample.source,
				[COMPACTED_CONTEXT]: sample.compacted,
				[CONTEXT_SEGMENTS]: sample.segments,
			}
			const before = JSON.stringify(source)
			const options = {
				...sample.options,
				nativeVideoUrl: () => Promise.resolve("https://example.invalid/video"),
			}
			const describe = (messages: Awaited<ReturnType<typeof toWireMessages>>) => ({
				json: JSON.stringify(messages),
				references: messages.map((m) => messageReference(m) ?? null),
			})
			expect(describe(toPlanningWireMessages(source, options)), `planning ${index}`).toEqual(sample.planning)
			expect(describe(await toWireMessages(source, options)), `wire ${index}`).toEqual(sample.wire)
			expect(JSON.stringify(source)).toBe(before)
		} finally {
			spy.mockRestore()
		}
	}
	expect(await toolMediaMessages(fixture.attachments)).toEqual(fixture.toolMedia)
})
