import testConfig from "../../tests/config.ts"
/** Opt-in, isolated synthetic private-thinking qualification. Never run against a busy model. */
import { spawnSync } from "node:child_process"
if (!testConfig.innerLiveUrl)
	throw new Error(
		"Set innerLiveUrl in .test-config.json to an available inference endpoint after coordinating model testing. See docs/inner-voice.md.",
	)
const result = spawnSync("npx", ["vitest", "run", "src/lib/server/inner-voice/live.test.ts"], {
	stdio: "inherit",
	env: process.env,
})
if (result.error) throw result.error
process.exitCode = result.status ?? 1
