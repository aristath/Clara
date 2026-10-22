/** Explicit production acceptance: real Clara playbook and chat tool calls. */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

const base = process.env.CLARA_BASE_URL ?? "http://127.0.0.1:3000"
const token = JSON.parse(readFileSync(join(homedir(), ".clara/shared/service-auth.json"), "utf8")).token
const headers = {
	"content-type": "application/json",
	"x-clara-service-token": token,
	"x-clara-service-user": process.env.CLARA_TEST_USER ?? "user-1",
}

async function request(path, body, extraHeaders = {}, method) {
	const response = await fetch(base + path, {
		method: method ?? (body === undefined ? "GET" : "POST"),
		headers: { ...headers, ...extraHeaders },
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
		signal: AbortSignal.timeout(180_000),
	})
	if (!response.ok) throw new Error(`${path}: HTTP ${response.status}: ${(await response.text()).slice(0, 500)}`)
	return response
}

const health = await (await request("/api/health")).json()
assert.equal(health.llm.ok, true, "Main model must remain available")
const catalog = await (await request("/api/tools")).json()
assert(
	catalog.tools.some((tool) => tool.name === "call_subconcious"),
	"Tool is missing from the running Core catalog",
)

// Verify the actual served entry and its referenced JS asset in this acceptance pass.
const html = await (await request("/app/overview")).text()
const asset = html.match(/(?:src|href)="([^"]+\.js)"/)?.[1]
assert(asset, "Served entry has no JS asset")
const servedAsset = await fetch(new URL(asset, new URL("/app/overview", base)), {
	headers,
	signal: AbortSignal.timeout(10_000),
})
assert(servedAsset.ok && (await servedAsset.text()).length > 0, "Served JS asset is unavailable")

const router = process.env.SUBCONCIOUS_BASE_URL ?? "http://127.0.0.1:8080/v1"
const modelsResponse = await fetch(`${router}/models`)
assert(modelsResponse.ok)
const models = await modelsResponse.json()
assert(
	models.data.some((model) => model.id === "subconcious"),
	"Router does not expose the subconcious alias",
)
const direct = await fetch(`${router}/chat/completions`, {
	method: "POST",
	headers: { "content-type": "application/json" },
	body: JSON.stringify({
		model: "subconcious",
		messages: [{ role: "user", content: "Reply exactly ROUTER_SUBCONCIOUS_READY" }],
		max_tokens: 32,
		temperature: 0,
	}),
})
assert(direct.ok)
const completion = await direct.json()
assert(completion.choices[0].message.content.includes("ROUTER_SUBCONCIOUS_READY"))
console.log(JSON.stringify({ router: "passed", model: completion.model }))

const created = await (
	await request("/api/playbooks", { name: `subconscious model live qualification ${Date.now()}` })
).json()
const playbookPath = `/api/playbooks/${encodeURIComponent(created.id)}`
let completed = false
try {
	const args = {
		prompt: "Return exactly these two CSV lines, without markdown:\nname,score\nAlex,7",
		temperature: 0,
		max_tokens: 64,
	}
	const steps = [
		{ id: "csv", args },
		{
			id: "unstructured",
			args: {
				prompt: 'Repeat exactly this incomplete JSON, without adding anything: {"unfinished":',
				temperature: 0,
				max_tokens: 64,
			},
		},
		{
			id: "partial",
			args: {
				prompt: "Write a long story about a forest.",
				temperature: 0,
				max_tokens: 1,
			},
		},
		{
			id: "thinking",
			args: {
				prompt: "What is 12 times 13?",
				thinking: true,
				max_tokens: 128,
				temperature: 0,
			},
		},
	]
	const markdown = `---
id: ${JSON.stringify(created.id)}
name: "subconscious model live qualification"
runAs: "caller"
---
${steps
	.map(
		({ id, args }) => `
--- step
id: "${id}"
type: "tool"
tool: "call_subconcious"
---

\`\`\`json
${JSON.stringify(args, null, 2)}
\`\`\`
`,
	)
	.join("\n")}`

	await request(playbookPath, { markdown }, {}, "PUT")
	const validation = await (await request(playbookPath + "/validate")).json()
	assert(validation.ok, JSON.stringify(validation.errors))
	const receipt = await (await request(playbookPath + "/run", {}, { "X-Clara-Run-Receipt": "1" })).json()
	assert(receipt.playbookRunId, "Missing playbook run receipt")
	let detail
	for (;;) {
		detail = await (await request(`/api/runs/${receipt.playbookRunId}`)).json()
		if (detail.run.status !== "running") break
		await new Promise((resolve) => setTimeout(resolve, 200))
	}
	assert.equal(detail.run.status, "done", JSON.stringify(detail.run))
	const outputs = Object.fromEntries(
		steps.map(({ id }) => {
			const output = detail.events
				.map((event) => event.payload)
				.find((event) => event?.type === "node:complete" && event.id === id)?.output
			assert.equal(typeof output, "string", `Missing persisted ${id} output`)
			return [id, JSON.parse(output.trim().split("\n").at(-1))]
		}),
	)
	assert.equal(typeof outputs.csv.model, "string")
	assert(outputs.csv.output.includes("name,score") && outputs.csv.output.includes("Alex,7"), outputs.csv.output)
	assert.equal(typeof outputs.unstructured.output, "string")
	assert.equal(outputs.partial.finish_reason, "length")
	assert.equal(typeof outputs.partial.output, "string")
	assert.equal(typeof outputs.thinking.reasoning, "string")
	console.log(JSON.stringify({ playbook: "passed", run_id: receipt.playbookRunId, outputs }))
	completed = true
} finally {
	if (!completed) await request(playbookPath + "/run", undefined, {}, "DELETE").catch(() => {})
	await request(playbookPath, undefined, {}, "DELETE")
}
