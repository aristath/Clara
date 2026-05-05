#!/usr/bin/env node
const baseUrl = process.env.ASSISTANT_BASE_URL || process.argv[3] || "http://localhost:3000"
const pipelineId = process.argv[2]

async function main() {
	if (!pipelineId) {
		console.error("Usage: npm run eval:pipeline -- <pipeline-id> [base-url]")
		process.exit(2)
	}
	const res = await fetch(`${baseUrl.replace(/\/$/, "")}/api/pipelines/${encodeURIComponent(pipelineId)}/validate`)
	if (!res.ok) {
		console.error(await res.text())
		process.exit(1)
	}
	const result = await res.json()
	for (const warning of result.warnings ?? []) console.warn(`warning: ${warning}`)
	for (const error of result.errors ?? []) console.error(`error: ${error}`)
	if (!result.ok) process.exit(1)
	console.log(`pipeline ${pipelineId} validation ok`)
}

main().catch((err) => {
	console.error(err?.message ?? err)
	process.exit(1)
})
