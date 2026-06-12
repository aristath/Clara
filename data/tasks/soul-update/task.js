/**
 * Runs inside the orchestrator VM sandbox (src/lib/server/tasks/orchestrator-runner.ts),
 * which injects `run`, `prompt`, `tool`, `magi`, and `task` as globals — so they are
 * declared for ESLint below rather than imported.
 */
/* global run, prompt, magi, console, process */

// Soul Update: use accumulated chat reactions to conservatively update Clara's identity.

// 1. Count unprocessed reactions
const countRaw = await run("count-reactions.sh")
const countData = JSON.parse(countRaw)

// Check if there are enough signals (the script returns JSON with threshold info)
// The count command returns an array; if empty, nothing to do
if (!Array.isArray(countData) || countData.length === 0) {
	console.log("Not enough reactions to process.")
	process.exit(0)
}

// 2. Fetch reactions and read current SOUL.md
const reactionsRaw = await run("fetch-reactions.sh")
const soul = await run("read-soul.sh")

// 3. Summarize reactions
const summaries = await prompt("summarize.md", { context: { reactions: reactionsRaw } })

// 4. Judge whether a change is warranted
const judgment = await prompt("judge.md", { context: { summaries, soul } })

const changeWarranted = judgment.trim().startsWith("CHANGE_WARRANTED:")
if (!changeWarranted) {
	console.log("No change warranted. Marking reactions as processed.")
	await run("mark-processed.sh", { env: { REACTIONS_JSON: reactionsRaw } })
	process.exit(0)
}

const brief = judgment

// 5. Consult MAGI
const magiBriefVerdict = await magi("magi-brief.md", { context: { summaries, brief, soul } })
const magiAgreed = magiBriefVerdict.includes("CONSENSUS: approve")
if (!magiAgreed) {
	console.log("MAGI did not agree the change is warranted. Marking reactions as processed.")
	await run("mark-processed.sh", { env: { REACTIONS_JSON: reactionsRaw } })
	process.exit(0)
}

// 6. Draft & refine loop (up to 5 iterations, requires unanimous 3/3 approval)
let currentDraft = ""
let magiFeedback = ""
let approved = false

for (let i = 0; i < 5; i++) {
	currentDraft = await prompt("draft-soul.md", {
		context: { brief, soul, magi_feedback: magiFeedback, previous_draft: currentDraft },
	})

	const magiReview = await magi("magi-review.md", {
		context: { brief, soul, draft: currentDraft, summaries },
	})

	// Check for unanimous approval (TALLY: 3/3)
	if (magiReview.includes("TALLY: 3/3")) {
		approved = true
		break
	}

	magiFeedback = magiReview
}

// 7. Final check
if (!approved) {
	console.log("SOUL.md draft was not unanimously approved. Marking reactions as processed.")
	await run("mark-processed.sh", { env: { REACTIONS_JSON: reactionsRaw } })
	process.exit(0)
}

// 8. Backup and write
await run("backup-soul.sh")
await run("write-soul.mjs", { env: { SOUL_CONTENT: currentDraft } })
await run("verify-write.sh")

// 9. Mark reactions as processed
await run("mark-processed.sh", { env: { REACTIONS_JSON: reactionsRaw } })
