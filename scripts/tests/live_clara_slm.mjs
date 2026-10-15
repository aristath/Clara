/** Explicit production acceptance: real Clara playbook and chat tool calls. */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { Agent } from "undici"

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
	catalog.tools.some((tool) => tool.name === "call_slm"),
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

// Opt in for a real near-limit prompt through Core, not just a larger allocation.
// This requires an idle B60 and can take minutes; ordinary acceptance stays short.
let fullContext
if (process.env.CLARA_SLM_FULL_CONTEXT === "1") {
	const dispatcher = new Agent({ headersTimeout: 0, bodyTimeout: 0 })
	async function native(path, body) {
		const response = await fetch(`http://127.0.0.1:8898${path}`, {
			method: body === undefined ? "GET" : "POST",
			headers: { "content-type": "application/json" },
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
			dispatcher,
		})
		assert(response.ok, `Native ${path}: HTTP ${response.status}`)
		return response.json()
	}
	try {
		const warm = await fetch("http://127.0.0.1:8897/generate", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ prompt: "Reply READY", max_tokens: 4, temperature: 0 }),
			dispatcher,
		})
		assert(warm.ok, `Full-context worker startup: HTTP ${warm.status}`)
		await warm.json()
		const props = await native("/props")
		assert.equal(props.default_generation_settings.n_ctx, 262144)
		assert.equal(props.total_slots, 1)
		let repetitions = 262000
		const target = 262120 // leaves 24 tokens for the answer and template differences
		for (let attempt = 0; attempt < 5; attempt++) {
			const prompt =
				"The secret code is ORCHID-731. Remember it.\n" +
				" grass".repeat(repetitions) +
				"\nWhat is the secret code from the beginning? Reply with only the code."
			const template = await native("/apply-template", {
				messages: [{ role: "user", content: prompt }],
				chat_template_kwargs: { enable_thinking: false },
			})
			const tokenized = await native("/tokenize", { content: template.prompt, add_special: true })
			const tokens = tokenized.tokens.length
			if (tokens >= target - 4 && tokens <= target) {
				fullContext = { prompt, tokens }
				break
			}
			repetitions = Math.max(1, Math.floor((repetitions * target) / tokens))
		}
		assert(fullContext, "Could not construct a near-limit prompt")
		console.log(JSON.stringify({ context_tokens: 262144, slots: 1, expected_prompt_tokens: fullContext.tokens }))
	} finally {
		await dispatcher.close()
	}
}

const created = await (await request("/api/playbooks", { name: `SLM live qualification ${Date.now()}` })).json()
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
	if (fullContext)
		steps.unshift({
			id: "full_context",
			args: {
				prompt: fullContext.prompt,
				temperature: 0,
				max_tokens: 16,
			},
		})

	const markdown = `---
id: ${JSON.stringify(created.id)}
name: "SLM live qualification"
runAs: "caller"
---
${steps
	.map(
		({ id, args }) => `
--- step
id: "${id}"
type: "tool"
tool: "call_slm"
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
		await new Promise((resolve) => setTimeout(resolve, fullContext ? 2000 : 200))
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
	assert.equal(outputs.csv.model, "qwen3.5-2b-mtp")
	assert(outputs.csv.output.includes("name,score") && outputs.csv.output.includes("Alex,7"), outputs.csv.output)
	assert.equal(typeof outputs.unstructured.output, "string")
	assert.equal(outputs.partial.finish_reason, "length")
	assert.equal(typeof outputs.partial.output, "string")
	assert.equal(typeof outputs.thinking.reasoning, "string")
	if (fullContext) {
		assert.equal(
			outputs.full_context.usage.prompt_tokens,
			fullContext.tokens,
			"Core must deliver the complete prompt without truncation",
		)
		assert.equal(typeof outputs.full_context.output, "string")
	}
	console.log(JSON.stringify({ playbook: "passed", run_id: receipt.playbookRunId, outputs }))
	completed = true
} finally {
	if (!completed) await request(playbookPath + "/run", undefined, {}, "DELETE").catch(() => {})
	await request(playbookPath, undefined, {}, "DELETE")
}

const marker = `SLM_LIVE_${Date.now()}`
const response = await request(
	"/api/chat",
	{
		messages: [
			{
				role: "user",
				content: `This is an authorized integration test. Discover and call call_slm with prompt "Return exactly ${marker}", max_tokens 32. Do not use speech or any other operational tool. After the tool succeeds, reply with its output.`,
			},
		],
		maxTokens: 1024,
		temperature: 0,
	},
	{ "X-Clara-Chat-Stream": "structured" },
)
const events = (await response.text())
	.trim()
	.split("\n")
	.filter(Boolean)
	.map((line) => JSON.parse(line))
const result = events.find((event) => event.type === "tool_result" && event.name === "call_slm")
assert(result && !result.isError && result.result.includes(marker), JSON.stringify(result ?? { missing: "call_slm" }))
assert(
	events
		.filter((event) => event.type === "text")
		.map((event) => event.text)
		.join("")
		.includes(marker),
	"Chat did not deliver the tool output",
)
console.log(JSON.stringify({ chat: "passed", tool: "call_slm", marker, output: result.result }))
