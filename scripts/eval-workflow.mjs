#!/usr/bin/env node
const baseUrl = process.env.ASSISTANT_BASE_URL || process.argv[3] || "http://localhost:3000"
const workflowId = process.argv[2]

async function main() {
	if (!workflowId) {
		console.error("Usage: npm run eval:workflow -- <workflow-id> [base-url]")
		process.exit(2)
	}
	const res = await fetch(`${baseUrl.replace(/\/$/, "")}/api/workflows/${encodeURIComponent(workflowId)}/validate`)
	if (!res.ok) {
		console.error(await res.text())
		process.exit(1)
	}
	const result = await res.json()
	for (const warning of result.warnings ?? []) console.warn(`warning: ${warning}`)
	for (const error of result.errors ?? []) console.error(`error: ${error}`)
	if (!result.ok) process.exit(1)
	console.log(`workflow ${workflowId} validation ok`)
}

main().catch((err) => {
	console.error(err?.message ?? err)
	process.exit(1)
})
