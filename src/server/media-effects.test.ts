import { expect, it, vi } from "vitest"
import { HttpError } from "$lib/server/http-kit"
import { mediaEffect } from "./media-effects"

const speech = vi.hoisted(() => vi.fn())
vi.mock("$lib/server/integrations/speech-http", () => ({ speechMediaResponse: speech }))

it.each([
	[new HttpError(422, "Invalid speech data"), 422, "Invalid speech data"],
	[new Error("private provider details"), 500, "Internal Server Error"],
])("preserves the public speech error contract through the private host", async (error, status, message) => {
	speech.mockRejectedValueOnce(error)
	const response = await mediaEffect("streamSpeech", { id: "speech" }, new Request("http://fixture"))
	expect(response.status).toBe(status)
	expect(await response.json()).toEqual({ message })
})
