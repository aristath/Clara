/**
 * Runs inside the orchestrator VM sandbox (src/lib/server/tasks/orchestrator-runner.ts),
 * which injects `run`, `prompt`, `tool`, `magi`, and `task` as globals — so they are
 * declared for ESLint below rather than imported.
 */
/* global run, prompt */

// Review recent chat windows for durable memories and store useful candidates.

const windowsRaw = await run("collect-windows.sh")
const windows = JSON.parse(windowsRaw)

for (const window of windows) {
	// Extract memory candidates from this window
	const candidatesRaw = await prompt("extract-memory-candidates.md", {
		context: { window: JSON.stringify(window, null, 2) },
	})

	// Split into individual memory lines
	const lines = candidatesRaw
		.split("\n")
		.map((l) => l.trim())
		.filter(Boolean)

	// Store each candidate after deduplication
	for (const memory of lines) {
		await run("dedup-store-memory.sh", { env: { CLARA_MEMORY: memory } })
	}

	// Mark this window as reviewed
	await run("mark-window-reviewed.sh", { env: { WINDOW_JSON: JSON.stringify(window) } })
}
