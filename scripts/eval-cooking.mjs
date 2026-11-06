// Run Clara's real agent loop and cooking tools against a configured live LLM.
// node scripts/eval-cooking.mjs /private/path/settings.json /tmp/cooking-report.json
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { createServer } from "vite"

const [settingsPath, reportPath] = process.argv.slice(2)
if (!settingsPath || !reportPath) throw new Error("Usage: node scripts/eval-cooking.mjs SETTINGS.json REPORT.json")
const settings = JSON.parse(readFileSync(settingsPath, "utf8"))
if (!settings.llmBaseUrl || !settings.defaultModel) throw new Error("Settings require llmBaseUrl and defaultModel")
const vite = await createServer({ server: { middlewareMode: true }, appType: "custom" })
const report = {
	model: settings.defaultModel,
	scope: "Clara agent loop + cooking tools + live configured LLM; isolated cooking context, not the deployed chat UI",
	cases: [],
}
try {
	const { runAgent } = await vite.ssrLoadModule("/src/lib/server/llm/agent/engine.ts")
	const { createLLMClient, streamChatCompletion } = await vite.ssrLoadModule("/src/lib/server/integrations/llm.ts")
	const { cookingTools } = await vite.ssrLoadModule("/src/lib/server/tools/cooking.ts")
	const { applyLlmStringsToToolDefinition } = await vite.ssrLoadModule("/src/lib/server/llm/strings.ts")
	const { toolResultToText } = await vite.ssrLoadModule("/src/lib/server/tools/types.ts")
	const { normalizeToolArguments } = await vite.ssrLoadModule("/src/lib/server/tools/argument-normalization.ts")
	const { domainOwnerAddress } = await vite.ssrLoadModule("/src/lib/server/core/domain-client.ts")
	if (!existsSync(domainOwnerAddress().socketPath))
		throw new Error("Start the matching local Go Core before running the cooking evaluation")
	const tools = cookingTools.map((tool) => ({
		...tool,
		definition: applyLlmStringsToToolDefinition(tool.definition),
	}))
	const client = createLLMClient(settings.llmBaseUrl, settings.llmApiKey)
	const prompts = settings.prompts ?? [
		"I have onions, tomatoes and basil. What can I cook, and what cheese would go well with them?",
		"I have tomatoe, onions and fresh basil. What cheeze should I add, and how should I cook them?",
		"I have aubergine, scallions, rice and freshly minced ginger. Suggest a useful dish and additions that would work with these ingredients.",
		"I want to replace chicken in ginger rice. I have tofu, tempeh and mushrooms. Compare these options and suggest how to cook the best ones.",
	]
	for (const prompt of prompts) {
		const record = { prompt, calls: [], answer: "", stoppedReason: "", error: "" }
		report.cases.push(record)
		console.log(`Cooking request ${report.cases.length}/${prompts.length}`)
		const agent = runAgent({
			messages: [
				{
					role: "system",
					content:
						"You are Clara, a practical cooking assistant. Use your cooking tools to ground ingredient recommendations in Epicure. Interpret ordinary wording, synonyms and obvious spelling variations yourself. Draw on all three models, keeping their evidence distinct. Give useful dishes, ingredient choices and cooking instructions in ordinary language. Distinguish your culinary interpretation from model findings. Handle tool corrections internally when the user's meaning is obvious.",
				},
				{ role: "user", content: prompt },
			],
			tools: tools.map((tool) => tool.definition),
			maxRounds: 40,
			stream: async function* (messages, definitions) {
				const stream = streamChatCompletion(client, {
					model: settings.defaultModel,
					messages,
					tools: definitions,
					stream: true,
					temperature: 0.2,
					max_tokens: 8192,
					parallel_tool_calls: false,
					...(settings.defaultReasoningEffort ? { reasoning_effort: settings.defaultReasoningEffort } : {}),
				})
				yield* stream
			},
			run: async (name, args) => {
				const tool = tools.find((entry) => entry.name === name)
				if (!tool) throw new Error(`Unknown cooking tool ${name}`)
				const call = { name, args, result: null, error: "" }
				record.calls.push(call)
				console.log(`  ${name}`)
				try {
					const normalized = normalizeToolArguments(args, tool.definition.function.parameters)
					call.result = await tool.execute(normalized)
					return toolResultToText(call.result)
				} catch (error) {
					call.error = String(error)
					throw error
				}
			},
		})
		let turn = await agent.next()
		while (!turn.done) turn = await agent.next()
		record.answer = turn.value.content
		record.stoppedReason = turn.value.stoppedReason
		const allModels = record.calls.some((call) => {
			const evidence = call.result?.data?.perspectives
			return evidence && ["recipe_context", "balanced", "chemistry"].every((key) => key in evidence)
		})
		if (!record.answer || record.stoppedReason !== "done" || !allModels)
			record.error = "Missing a completed answer or evidence from all three models"
		writeFileSync(reportPath, JSON.stringify(report, null, 2) + "\n")
		console.log(`  ${record.stoppedReason}; ${record.calls.length} calls; all models: ${allModels}`)
	}
	if (report.cases.some((entry) => entry.error)) throw new Error(`Cooking evaluation failed; see ${reportPath}`)
} finally {
	writeFileSync(reportPath, JSON.stringify(report, null, 2) + "\n")
	await vite.close()
}
