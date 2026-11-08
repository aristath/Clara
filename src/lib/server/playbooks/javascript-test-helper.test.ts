import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"
import { runJavascriptHelper } from "./javascript-test-helper"

it("runs a real physical child through the Go JavaScript fixture executable", () => {
	const directory = mkdtempSync(join(tmpdir(), "clara-javascript-physical-")),
		filename = join(directory, "helper.mjs"),
		literal = "literal; $(never-executed)"
	try {
		writeFileSync(
			filename,
			`import {spawnSync} from "node:child_process";
const result=spawnSync("/bin/sh",["-c",'printf "%s" "$VALUE"; printf diagnostic >&2; exit 7'],{env:{VALUE:${JSON.stringify(literal)}},encoding:"utf8"});
if(result.error)throw result.error;
process.stdout.write(JSON.stringify({status:result.status,stdout:result.stdout,stderr:result.stderr}));`,
		)
		expect(JSON.parse(runJavascriptHelper(filename, directory, {}))).toEqual({
			status: 7,
			stdout: literal,
			stderr: "diagnostic",
		})
	} finally {
		rmSync(directory, { recursive: true, force: true })
	}
})
