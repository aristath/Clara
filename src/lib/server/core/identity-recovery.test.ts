import {
	copyFileSync,
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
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
	vi.doUnmock("./app-root.ts")
	vi.doUnmock("./paths.ts")
	vi.resetModules()
	for (const root of roots.splice(0)) {
		const log = join(root, "pids")
		if (existsSync(log))
			for (const pid of readFileSync(log, "utf8").trim().split(/\s+/).map(Number)) {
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
	const root = mkdtempSync(join(tmpdir(), "clara-identity-recovery-"))
	roots.push(root)
	for (const name of [".bin", "scripts", "data", "users"]) mkdirSync(join(root, name))
	copyFileSync(resolve("data/runtime.json"), join(root, "data/runtime.json"))
	copyFileSync(resolve("data/soul-seed.md"), join(root, "data/soul-seed.md"))
	symlinkSync(resolve("scripts/go-store-worker.mjs"), join(root, "scripts/go-store-worker.mjs"))
	const native = resolve(".bin/identity"),
		armed = join(root, "armed"),
		dropped = join(root, "dropped"),
		pids = join(root, "pids")
	writeFileSync(
		join(root, ".bin/identity"),
		`#!${process.execPath}
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {existsSync,readFileSync,writeFileSync,appendFileSync,renameSync,mkdirSync} from 'node:fs';
appendFileSync(${JSON.stringify(pids)},process.pid+'\\n');
const child=spawn(${JSON.stringify(native)},[],{stdio:['pipe','pipe','inherit']});
const publications=new Set(),proposals=new Set();
const count=()=>existsSync(${JSON.stringify(dropped)})?Number(readFileSync(${JSON.stringify(dropped)},'utf8')):0;
const mode=()=>existsSync(${JSON.stringify(armed)})?readFileSync(${JSON.stringify(armed)},'utf8'):'';
const interrupt=()=>{writeFileSync(${JSON.stringify(dropped)},String(count()+1));child.kill('SIGKILL');process.kill(process.pid,'SIGKILL')};
const replaceStorage=()=>{renameSync(${JSON.stringify(join(root, "users"))},${JSON.stringify(join(root, "users-original"))});mkdirSync(${JSON.stringify(join(root, "users"))});writeFileSync(${JSON.stringify(dropped)},String(count()+1))};
const input=createInterface({input:process.stdin});
input.on('line',line=>{const q=JSON.parse(line);if(q.request.domain==='soul-proposal'){proposals.add(q.id);if(mode()==='proposal-before'&&count()===0)interrupt()}if(q.request.op==='publish'){publications.add(q.id);if(mode()==='storage-before'&&count()===0)replaceStorage();if((mode()==='before'&&count()===0)||mode()==='repeated')interrupt()}child.stdin.write(line+'\\n')});
input.on('close',()=>child.stdin.end());
createInterface({input:child.stdout}).on('line',line=>{const q=JSON.parse(line);if(proposals.has(q.id)&&mode()==='proposal-after'&&count()===0)interrupt();if(publications.has(q.id)&&!q.reply.value.error&&mode()==='after'&&count()<2)interrupt();if(publications.has(q.id)&&!q.reply.value.error&&mode()==='flush'&&count()<2){writeFileSync(${JSON.stringify(dropped)},String(count()+1));q.reply.value={result:null,error:'directory flush interrupted',errno:-5,published:true};line=JSON.stringify(q)}if(publications.has(q.id)&&!q.reply.value.error&&mode()==='storage-after'&&count()===0){replaceStorage();q.reply.value={result:null,error:'publication reply interrupted',published:true};line=JSON.stringify(q)}process.stdout.write(line+'\\n')});
child.on('exit',code=>process.exit(code??1));
process.on('SIGTERM',()=>{child.kill();process.exit(0)});
`,
		{ mode: 0o755 },
	)
	vi.doMock("./app-root.ts", () => ({ appRoot: () => root }))
	vi.doMock("./paths.ts", () => ({
		USERS_DIR: join(root, "users"),
		CLARA_DIR: root,
		SHARED_DIR: join(root, "shared"),
		CLARA_SCOPE_ID: "clara",
	}))
	vi.spyOn(console, "warn").mockImplementation(() => undefined)
	vi.resetModules()
	return { root, armed, dropped, identity: await import("./identity") }
}

for (const target of ["soul", "user"] as const) {
	for (const operation of ["save", "restore"] as const) {
		it(`recovers ${target} ${operation} after repeated lost native replies without adding revisions`, async () => {
			const { root, armed, dropped, identity } = await harness()
			await identity.saveIdentity(target, "original", 0)
			if (operation === "restore") await identity.saveIdentity(target, "changed", 1)
			writeFileSync(armed, "after")
			const saved =
				operation === "save"
					? await identity.saveIdentity(target, "completed", 1)
					: await identity.restoreIdentity(target, 1, 2)
			expect(saved.version).toBe(operation === "save" ? 2 : 3)
			expect(readFileSync(dropped, "utf8")).toBe("2")
			expect(identity.listIdentityVersions(target)).toHaveLength(saved.version)
			expect(identity.getIdentity(target)).toBe(operation === "save" ? "completed" : "original")
			await identity.saveIdentity(target, "newer", saved.version)
			expect(identity.getIdentity(target)).toBe("newer")
			expect(existsSync(join(root, "users/user-1/identity", target))).toBe(true)
		}, 15_000)
	}
}
it("resumes a prepared publication after interruption before execution", async () => {
	const { armed, dropped, identity } = await harness()
	await identity.saveIdentity("user", "original", 0)
	writeFileSync(armed, "before")
	expect((await identity.saveIdentity("user", "completed", 1)).version).toBe(2)
	expect(identity.getIdentity("user")).toBe("completed")
	expect(readFileSync(dropped, "utf8")).toBe("1")
})
it("recovers seeding without replacing the first completed SOUL", async () => {
	const { armed, dropped, identity } = await harness()
	writeFileSync(armed, "after")
	await identity.seedSoul()
	expect(readFileSync(dropped, "utf8")).toBe("2")
	expect(identity.listIdentityVersions("soul")).toHaveLength(1)
	await identity.seedSoul()
	expect(identity.nextIdentityVersion("soul")).toBe(2)
})

it("keeps Core usable when a worker needs repair and resumes after repair", async () => {
	const { root, identity } = await harness()
	const executable = join(root, ".bin/identity"),
		proxy = readFileSync(executable)
	writeFileSync(executable, `#!${process.execPath}\nprocess.stdin.once('data',()=>process.exit(7))\n`, {
		mode: 0o755,
	})
	expect(identity.getIdentity("soul")).toBe("")
	expect(() => identity.readIdentity("soul")).toThrow("exited (7)")
	await new Promise((resolve) => setTimeout(resolve, 0))
	writeFileSync(executable, proxy, { mode: 0o755 })
	await identity.seedSoul()
	expect(identity.listIdentityVersions("soul")).toHaveLength(1)
})

it("yields to Core throughout repeated interruptions and completes the retained edit after repair", async () => {
	const { armed, dropped, identity } = await harness()
	await identity.saveIdentity("user", "original", 0)
	writeFileSync(armed, "repeated")
	const pending = identity.saveIdentity("user", "retained", 1)
	try {
		// This polling timer cannot run if recovery blocks Core's event loop.
		await vi.waitFor(() => expect(Number(readFileSync(dropped, "utf8"))).toBeGreaterThanOrEqual(3), {
			timeout: 10_000,
		})
	} finally {
		writeFileSync(armed, "")
	}
	expect((await pending).version).toBe(2)
	expect(identity.getIdentity("user")).toBe("retained")
	expect(identity.listIdentityVersions("user")).toHaveLength(2)
}, 15_000)

for (const target of ["soul", "user"] as const) {
	it(`confirms a published ${target} restore after repeated flush errors without appending again`, async () => {
		const { armed, dropped, identity } = await harness()
		await identity.saveIdentity(target, "original", 0)
		await identity.saveIdentity(target, "changed", 1)
		writeFileSync(armed, "flush")
		expect((await identity.restoreIdentity(target, 1, 2)).version).toBe(3)
		expect(readFileSync(dropped, "utf8")).toBe("2")
		expect(identity.getIdentity(target)).toBe("original")
		expect(identity.listIdentityVersions(target)).toHaveLength(3)
	})
}

for (const phase of ["before", "after"]) {
	it(`retains a first save when storage is replaced ${phase} publication and resumes on restoration`, async () => {
		const { root, armed, dropped, identity } = await harness()
		writeFileSync(armed, `storage-${phase}`)
		const pending = identity.saveIdentity("user", "retained", 0)
		const users = join(root, "users"),
			original = join(root, "users-original")
		try {
			await vi.waitFor(() => expect(readFileSync(dropped, "utf8")).toBe("1"), { timeout: 10_000 })
			// Wait through a retry against the replacement, with Core still responsive.
			await new Promise((resolve) => setTimeout(resolve, 350))
			expect(readdirSync(users)).toEqual([])
		} finally {
			if (existsSync(original)) {
				rmSync(users, { recursive: true, force: true })
				renameSync(original, users)
			}
		}
		expect((await pending).version).toBe(1)
		expect(identity.getIdentity("user")).toBe("retained")
		expect(identity.listIdentityVersions("user")).toHaveLength(1)
	}, 15_000)
}

for (const target of ["soul", "user"] as const) {
	it(`resumes a prepared ${target} save after temporary write permissions recover`, async () => {
		const { identity } = await harness()
		await identity.saveIdentity(target, "original", 0)
		const { identityQuery } = await import("./identity-engine")
		const query = identityQuery.async
		let interrupted = false
		vi.spyOn(identityQuery, "async").mockImplementation(async <T>(request: Record<string, unknown>): Promise<T> => {
			if (request.op !== "publish" || interrupted) return query<T>(request)
			interrupted = true
			const directory = (request.plan as { directory: string }).directory
			chmodSync(directory, 0o500)
			try {
				const reply = await query<T>(request)
				expect(reply).toMatchObject({ errno: -13, retryable: true })
				return reply
			} finally {
				chmodSync(directory, 0o700)
			}
		})
		expect((await identity.saveIdentity(target, "retained", 1)).version).toBe(2)
		expect(identity.getIdentity(target)).toBe("retained")
		expect(identity.listIdentityVersions(target)).toHaveLength(2)
	})
}

for (const failure of ["user-permissions", "soul-permissions", "soul-missing-module"] as const) {
	it(`waits for an unreadable receipt to recover (${failure})`, async () => {
		const { identity } = await harness()
		const target = failure.startsWith("user") ? "user" : "soul"
		await identity.saveIdentity(target, "original", 0)
		const { identityQuery } = await import("./identity-engine")
		const query = identityQuery.async
		let unreadable = "",
			interrupted = false,
			confirmedPending = false
		const repair = () => {
			if (!unreadable) return
			if (failure === "soul-missing-module") renameSync(`${unreadable}.saved`, unreadable)
			else chmodSync(unreadable, 0o600)
			unreadable = ""
		}
		vi.spyOn(identityQuery, "async").mockImplementation(async <T>(request: Record<string, unknown>): Promise<T> => {
			const reply = await query<T>(request)
			if (request.op !== "publish") return reply
			if (!interrupted) {
				interrupted = true
				const directory = (request.plan as { directory: string }).directory
				unreadable =
					target === "user" ? join(directory, "000002.md") : join(directory, "000002", "SOUL-CORE.md")
				if (failure === "soul-missing-module") renameSync(unreadable, `${unreadable}.saved`)
				else chmodSync(unreadable, 0)
				return { ...reply, error: "publication reply interrupted", published: true, result: null }
			}
			if (unreadable) {
				expect(reply).toMatchObject({ code: "IDENTITY_STORAGE_UNAVAILABLE", retryable: true })
				confirmedPending = true
				repair()
			}
			return reply
		})
		try {
			expect((await identity.saveIdentity(target, "retained", 1)).version).toBe(2)
		} finally {
			repair()
		}
		expect(confirmedPending).toBe(true)
		expect(identity.getIdentity(target)).toBe("retained")
		expect(identity.listIdentityVersions(target)).toHaveLength(2)
	})
}

it("resumes a first profile save if directory creation is temporarily unavailable", async () => {
	const { root, identity } = await harness()
	const { identityQuery } = await import("./identity-engine")
	const query = identityQuery.async
	let interrupted = false
	vi.spyOn(identityQuery, "async").mockImplementation(async <T>(request: Record<string, unknown>): Promise<T> => {
		if (request.op !== "prepare" || interrupted) return query<T>(request)
		interrupted = true
		const users = join(root, "users")
		chmodSync(users, 0o500)
		try {
			const reply = await query<T>(request)
			expect(reply).toMatchObject({ code: "IDENTITY_STORAGE_UNAVAILABLE", retryable: true })
			return reply
		} finally {
			chmodSync(users, 0o700)
		}
	})
	expect((await identity.saveIdentity("user", "first retained edit", 0, "new-profile")).version).toBe(1)
	expect(identity.getIdentity("user", "new-profile")).toBe("first retained edit")
	expect(identity.listIdentityVersions("user", "new-profile")).toHaveLength(1)
})

for (const phase of ["before", "after"]) {
	it(`reconnects pure proposal preparation after actual worker loss ${phase} its reply without changing identity`, async () => {
		const { identity, armed, dropped } = await harness()
		await identity.saveIdentity("soul", "Original words", 0)
		const original = identity.readIdentity("soul")!
		writeFileSync(armed, `proposal-${phase}`)
		const { prepareSoulProposal } = await import("../soul/proposal")
		const prepared = prepareSoulProposal(original, { content: "Proposed words" }, "front")
		expect(prepared.soulDefinition.modules["SOUL-CORE.md"]).toBe("Proposed words")
		expect(prepared.soulDefinition.modules["SOUL-CORE-SUBCONSCIOUS.md"]).toBe("Original words")
		expect(identity.readIdentity("soul")).toEqual(original)
		expect(identity.listIdentityVersions("soul")).toHaveLength(1)
		expect(readFileSync(dropped, "utf8")).toBe("1")
	})
}
