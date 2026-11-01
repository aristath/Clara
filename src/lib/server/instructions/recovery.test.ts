import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs"
import { join, resolve } from "node:path"
import { tmpdir } from "node:os"
import { afterEach, expect, it, vi } from "vitest"

const roots: string[] = []
afterEach(() => {
	vi.restoreAllMocks()
	vi.doUnmock("../core/app-root.ts")
	vi.doUnmock("../core/overlay.ts")
	vi.resetModules()
	for (const root of roots.splice(0)) {
		if (existsSync(join(root, "pids")))
			for (const pid of readFileSync(join(root, "pids"), "utf8").trim().split(/\s+/).map(Number)) {
				try {
					process.kill(pid, "SIGTERM")
				} catch {
					/* already exited */
				}
			}
		rmSync(root, { recursive: true, force: true })
	}
})
async function harness() {
	const root = mkdtempSync(join(tmpdir(), "clara-instructions-recovery-"))
	roots.push(root)
	for (const dir of [".bin", "scripts", "data", "overlay"]) mkdirSync(join(root, dir))
	symlinkSync(resolve("scripts/go-store-worker.mjs"), join(root, "scripts/go-store-worker.mjs"))
	const armed = join(root, "armed"),
		dropped = join(root, "dropped"),
		pids = join(root, "pids")
	writeFileSync(
		join(root, ".bin/instructions"),
		`#!${process.execPath}
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {existsSync,readFileSync,writeFileSync,appendFileSync} from 'node:fs';
appendFileSync(${JSON.stringify(pids)},process.pid+'\\n');
const child=spawn(${JSON.stringify(resolve(".bin/instructions"))},[],{stdio:['pipe','pipe','inherit']});
const pending=new Map();
const count=()=>existsSync(${JSON.stringify(dropped)})?Number(readFileSync(${JSON.stringify(dropped)},'utf8')):0;
const mode=()=>existsSync(${JSON.stringify(armed)})?readFileSync(${JSON.stringify(armed)},'utf8'):'';
function interrupt(){writeFileSync(${JSON.stringify(dropped)},String(count()+1));child.kill('SIGKILL');process.kill(process.pid,'SIGKILL')}
const input=createInterface({input:process.stdin});
input.on('line',line=>{const q=JSON.parse(line);pending.set(q.id,q.request.op);if(q.request.op==='save-skill'&&((mode()==='before'&&count()===0)||mode()==='repeated'))interrupt();child.stdin.write(line+'\\n')});
input.on('close',()=>child.stdin.end());
createInterface({input:child.stdout}).on('line',line=>{const q=JSON.parse(line);if(['save-skill','delete-skill','reset-skill'].includes(pending.get(q.id))&&!q.reply.value.error&&mode()==='after'&&count()<2)interrupt();pending.delete(q.id);process.stdout.write(line+'\\n')});
child.on('exit',code=>process.exit(code??1));
process.on('SIGTERM',()=>{child.kill();process.exit(0)});
`,
		{ mode: 0o755 },
	)
	vi.doMock("../core/app-root.ts", () => ({ appRoot: () => root }))
	vi.doMock("../core/overlay.ts", async (original) => ({
		...(await original<typeof import("../core/overlay.ts")>()),
		OVERLAY_DIR: join(root, "overlay"),
	}))
	vi.spyOn(console, "warn").mockImplementation(() => undefined)
	vi.resetModules()
	return { root, armed, dropped, api: await import("./skills") }
}
const input = { name: "Retained", description: "", content: "Complete retained body" }
for (const phase of ["before", "after"])
	it(`recovers a save with actual worker interruption ${phase} execution`, async () => {
		const { root, armed, dropped, api } = await harness()
		writeFileSync(armed, phase)
		expect(await api.saveSkill("retained", input)).toMatchObject({ ...input, content: `\n${input.content}\n` })
		expect(readFileSync(dropped, "utf8")).toBe(phase === "before" ? "1" : "2")
		expect(readFileSync(join(root, "overlay/skills/retained/SKILL.md"), "utf8")).toContain(input.content)
	}, 15_000)
for (const operation of ["deleteSkill", "resetSkillOverlay"] as const)
	it(`confirms ${operation} after repeated lost replies`, async () => {
		const { root, armed, dropped, api } = await harness()
		await api.saveSkill("retained", input)
		writeFileSync(armed, "after")
		expect(await api[operation]("retained")).toMatchObject({ ok: true })
		expect(readFileSync(dropped, "utf8")).toBe("2")
		expect(existsSync(join(root, "overlay/skills/retained"))).toBe(false)
	}, 15_000)
it("retains pending edits in order while recovery yields to Core", async () => {
	const { armed, dropped, api } = await harness()
	writeFileSync(armed, "repeated")
	const first = api.saveSkill("retained", input)
	const second = api.saveSkill("retained", { ...input, content: "newer" })
	try {
		await vi.waitFor(() => expect(Number(readFileSync(dropped, "utf8"))).toBeGreaterThanOrEqual(3), {
			timeout: 10_000,
		})
	} finally {
		writeFileSync(armed, "")
	}
	expect((await first).content).toBe(`\n${input.content}\n`)
	expect((await second).content).toBe("\nnewer\n")
	expect((await api.loadSkill("retained"))?.content).toBe("\nnewer\n")
}, 15_000)
it("completes a retained edit after actual filesystem permissions recover", async () => {
	const { root, api } = await harness()
	await api.saveSkill("retained", input)
	const path = join(root, "overlay/skills/retained/SKILL.md")
	const { instructionsQuery } = await import("./engine")
	const query = instructionsQuery.async
	let interrupted = false
	vi.spyOn(instructionsQuery, "async").mockImplementation(async <T>(request: Record<string, unknown>): Promise<T> => {
		if (request.op !== "save-skill" || interrupted) return query<T>(request)
		interrupted = true
		chmodSync(path, 0o400)
		try {
			const reply = await query<T>(request)
			expect(reply).toMatchObject({ errno: -13, retryable: true })
			return reply
		} finally {
			chmodSync(path, 0o600)
		}
	})
	expect((await api.saveSkill("retained", { ...input, content: "recovered" })).content).toBe("\nrecovered\n")
})
for (const directory of ["data", "overlay"])
	it(`retains an acknowledged edit while the original ${directory} directory is unavailable`, async () => {
		const { root, api } = await harness()
		const { instructionsQuery } = await import("./engine")
		const query = instructionsQuery.async
		let replaced = false,
			confirmed = false
		const path = join(root, directory),
			original = `${path}-original`
		const restore = () => {
			if (!existsSync(original)) return
			rmSync(path, { recursive: true, force: true })
			renameSync(original, path)
		}
		vi.spyOn(instructionsQuery, "async").mockImplementation(
			async <T>(request: Record<string, unknown>): Promise<T> => {
				const reply = await query<T>(request)
				if (request.op !== "save-skill") return reply
				if (!replaced) {
					replaced = true
					renameSync(path, original)
					mkdirSync(path)
					return { result: null, error: "publication reply interrupted", published: true } as T
				}
				if (!confirmed) {
					expect(reply).toMatchObject({ retryable: true })
					expect((reply as { error: string }).error).toContain("Runtime directory changed")
					expect(existsSync(join(path, "skills"))).toBe(false)
					confirmed = true
					restore()
				}
				return reply
			},
		)
		try {
			expect((await api.saveSkill("retained", input)).content).toBe(`\n${input.content}\n`)
		} finally {
			restore()
		}
		expect(confirmed).toBe(true)
	})
it("preserves non-finite numeric metadata for in-process callers and its JSON serialization", async () => {
	const { root } = await harness()
	mkdirSync(join(root, "data/agents"))
	writeFileSync(join(root, "data/agents/large.md"), `---\ntemperature: ${"9".repeat(400)}\n---\nbase`)
	const { listAgents, resolveAgent } = await import("./agents")
	expect((await listAgents())[0].temperature).toBe(Infinity)
	const agent = await resolveAgent("large", { skills: false })
	expect(agent?.temperature).toBe(Infinity)
	expect((JSON.parse(JSON.stringify(agent)) as { temperature: unknown }).temperature).toBe(null)
})
it("retains optional own properties that JSON omits at the native boundary", async () => {
	const { root, api } = await harness()
	mkdirSync(join(root, "data/skills/core"), { recursive: true })
	writeFileSync(join(root, "data/skills/core/SKILL.md"), "core")
	mkdirSync(join(root, "data/agents"))
	writeFileSync(join(root, "data/agents/plain.md"), "plain")
	const { listAgents, resolveAgent } = await import("./agents")
	expect((await listAgents())[0]).toHaveProperty("temperature", undefined)
	expect(await resolveAgent("plain", { skills: false })).toHaveProperty("temperature", undefined)
	expect(await api.loadSkill("core")).toHaveProperty("source", undefined)
	await api.saveSkill("local", input)
	expect((await api.listSkillRecords()).find((skill) => skill.id === "local")).toHaveProperty(
		"coreSnapshot",
		undefined,
	)
})
it("retains the input captured when a save was called, including while it is queued", async () => {
	const { api } = await harness()
	const draft = { ...input }
	const pending = api.saveSkill("retained", draft)
	draft.content = "A later mutation of the caller's draft"
	expect((await pending).content).toBe(`\n${input.content}\n`)
})
