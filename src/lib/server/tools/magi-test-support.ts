import { modelTestEndpoint } from "../llm/http-test-support"

export interface MagiReviewOptions { agent?: string }

/** Controlled provider for the real native MAGI workflow. Review policy stays
 * with its canonical owner; only the four model responses are supplied here. */
export async function magiTestModel(review: (prompt: string, opts?: MagiReviewOptions) => Promise<string>) {
	let verdict: Promise<string> | undefined
	const baseURL = await modelTestEndpoint(async (url, init) => {
		if (!init?.body)
			return Response.json(
				typeof url === "string" && url.endsWith("/api/models")
					? [{ id: "fixture-review", context: 200000 }]
					: [],
			)
		const request = JSON.parse(init.body as string) as {
			messages: { role: string; content: string }[]
		}
		const prompt = request.messages.findLast((message) => message.role === "user")?.content ?? ""
		verdict ??= review(prompt, { agent: "magi" })
		const accepted = await verdict
		const aggregator = request.messages.some(
			(message) => message.role === "system" && message.content.includes("MAGI aggregator"),
		)
		const content = aggregator
			? accepted
			: `VOTE: ${/CONSENSUS: reject/i.test(accepted) ? "reject" : "approve"}\nREASONING: Controlled review.`
		return Response.json({ choices: [{ finish_reason: "stop", message: { content } }] })
	}, "file")
	return {
		settings: { llmBaseUrl: baseURL, llmApiKey: "fixture", defaultModel: "fixture-review", mcpServers: [] },
		reset() {
			verdict = undefined
		},
	}
}
