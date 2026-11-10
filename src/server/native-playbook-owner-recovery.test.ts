import { expect, it } from "vitest"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { CLARA_DIR } from "../lib/server/core/paths"
import { domainQueryAsync, domainTransport } from "../lib/server/core/domain-client"
import { executionEffect } from "../lib/server/core/execution-client"
import { restartTestCoreOwner } from "./test-core-owner"

it("keeps the actual VM, child and canonical publication when Core is killed", async () => {
	const book = join(CLARA_DIR, "playbooks", "native-process-loss")
	mkdirSync(book, { recursive: true })
	mkdirSync(join(CLARA_DIR, "shared"), { recursive: true })
	writeFileSync(
		join(CLARA_DIR, "shared", "settings.json"),
		JSON.stringify({ defaultModel: "controlled-no-model", mcpServers: [], memoryContext: { enabled: false } }),
	)
	writeFileSync(join(book, "playbook.json"), JSON.stringify({ name: "Native process loss", cwd: book }))
	writeFileSync(
		join(book, "playbook.js"),
		`const fs=require("node:fs");fs.appendFileSync(playbook.dir+"/accepted","x");
const child=require("node:child_process").spawnSync("/bin/sh",["-c",'printf x >> "$1"; while [ ! -f "$2" ]; do /bin/sleep 0.01; done; printf retained',"--",playbook.dir+"/child",playbook.dir+"/continue"],{encoding:"utf8"});
if(child.status!==0)throw new Error("Controlled child failed");await finish({ok:true,text:child.stdout+" α🐾"});`,
	)
	const nativeBefore = executionEffect<{ host: string }>("jobProvider", { command: "list" }).host
	const started = await domainTransport.async<{ status: number; result: { playbookRunId: string } }>({
		domain: "_test-http",
		method: "POST",
		path: "/api/playbooks/native-process-loss/run",
		user: "user-1",
		raw: "{}",
		headers: { "X-Clara-Run-Receipt": "1" },
	})
	expect(started.status, JSON.stringify(started)).toBe(200)
	const id = started.result.playbookRunId
	try {
		await expect
			.poll(() => {
				try {
					return readFileSync(join(book, "child"), "utf8")
				} catch {
					return ""
				}
			})
			.toBe("x")
		const replacement = await restartTestCoreOwner("SIGKILL")
		expect(replacement.after).not.toBe(replacement.before)
		expect(executionEffect<{ host: string }>("jobProvider", { command: "list" }).host).toBe(nativeBefore)
		writeFileSync(join(book, "continue"), "continue")
		await expect
			.poll(
				() =>
					executionEffect<{ status: string }>("playbookRuntime", { method: "getWorkItem", args: [id] })
						.status,
			)
			.toBe("done")
		expect(readFileSync(join(book, "accepted"), "utf8")).toBe("x")
		expect(readFileSync(join(book, "child"), "utf8")).toBe("x")
		expect(
			executionEffect<{ output: string }>("playbookRuntime", { method: "getPlaybookRunOutput", args: [id] })
				.output,
		).toContain("retained α🐾")
	} finally {
		writeFileSync(join(book, "continue"), "continue")
		await domainQueryAsync({ domain: "playbook-queue", command: "stop" })
	}
})
