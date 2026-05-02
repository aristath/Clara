#!/usr/bin/env node
import Database from "better-sqlite3"
import { homedir } from "node:os"
import { dirname, resolve } from "node:path"

const argv = process.argv.slice(2)

const SECTOR_WEIGHTS = {
	episodic: 1.2,
	semantic: 1.0,
	procedural: 1.1,
	emotional: 1.3,
	reflective: 0.8
}

const BETA = 2
const EPSILON = 1e-8

function argValue(name, fallback) {
	const index = argv.indexOf(name)
	if (index === -1) return fallback
	const value = argv[index + 1]
	if (!value || value.startsWith("--")) throw new Error(`Missing value for ${name}`)
	return value
}

function hasFlag(name) {
	return argv.includes(name)
}

function expandPath(value) {
	if (!value) return value
	if (value === "~") return homedir()
	if (value.startsWith("~/")) return resolve(homedir(), value.slice(2))
	if (value.startsWith("@/")) {
		const workspace = process.env.ASSISTANT_WORKSPACE || process.env.WORKSPACE || "~/.assistant"
		return resolve(expandPath(workspace), value.slice(2))
	}
	return value
}

function vectorToBuffer(vector) {
	return Buffer.from(new Float32Array(vector).buffer)
}

function cosine(a, b) {
	let dot = 0
	let normA = 0
	let normB = 0
	for (let i = 0; i < a.length; i++) {
		const x = a[i]
		const y = b[i]
		dot += x * y
		normA += x * x
		normB += y * y
	}
	const denom = Math.sqrt(normA) * Math.sqrt(normB)
	return denom ? dot / denom : 0
}

function meanVector(embeddings) {
	const dim = embeddings[0]?.vector.length
	if (!dim) throw new Error("Cannot calculate a mean vector from an empty embedding set")

	const weighted = new Array(dim).fill(0)
	const expSum = embeddings.reduce((sum, item) => {
		const weight = SECTOR_WEIGHTS[item.sector] ?? 1
		return sum + Math.exp(BETA * weight)
	}, 0)

	for (const item of embeddings) {
		const weight = SECTOR_WEIGHTS[item.sector] ?? 1
		const sectorWeight = Math.exp(BETA * weight) / expSum
		for (let i = 0; i < dim; i++) weighted[i] += item.vector[i] * sectorWeight
	}

	const norm = Math.sqrt(weighted.reduce((sum, value) => sum + value * value, 0)) + EPSILON
	return weighted.map((value) => value / norm)
}

function uniqueSectors(primarySector, storedSectors) {
	const seen = new Set()
	const result = []
	for (const sector of [primarySector, ...storedSectors]) {
		if (!sector || seen.has(sector)) continue
		seen.add(sector)
		result.push(sector)
	}
	return result.length ? result : ["semantic"]
}

async function embedBatch({ baseUrl, apiKey, model, dim, timeoutMs }, inputs) {
	const controller = new AbortController()
	const timer = setTimeout(() => controller.abort(), timeoutMs)
	try {
		const res = await fetch(`${baseUrl.replace(/\/$/, "")}/embeddings`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: `Bearer ${apiKey}`
			},
			body: JSON.stringify({ input: inputs, model, dimensions: dim }),
			signal: controller.signal
		})
		if (!res.ok) {
			const body = await res.text().catch(() => "")
			throw new Error(`Embedding request failed with ${res.status}${body ? `: ${body}` : ""}`)
		}
		const json = await res.json()
		if (!Array.isArray(json.data)) throw new Error("Embedding response did not include a data array")
		const rows = [...json.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
		if (rows.length !== inputs.length) {
			throw new Error(`Embedding response returned ${rows.length} vectors for ${inputs.length} inputs`)
		}
		return rows.map((row, index) => {
			const vector = row.embedding
			if (!Array.isArray(vector)) throw new Error(`Embedding ${index} is not an array`)
			if (vector.length !== dim) {
				throw new Error(`Embedding ${index} has ${vector.length} dimensions; expected ${dim}`)
			}
			return vector
		})
	} finally {
		clearTimeout(timer)
	}
}

function usage() {
	console.log(`Usage: npm run openmemory:reembed -- [options]

Options:
  --db <path>          SQLite database path (default: OM_DB_PATH or ~/.assistant/openmemory.sqlite)
  --base-url <url>    OpenAI-compatible base URL (default: OM_OPENAI_BASE_URL or http://127.0.0.1:8091/v1)
  --model <name>      Embedding model id (default: OM_OPENAI_MODEL or embeddinggemma)
  --dim <number>      Expected embedding dimension (default: OM_VEC_DIM or 768)
  --batch-size <n>    Embeddings per request (default: 16)
  --timeout-ms <n>    Request timeout in ms (default: 120000)
  --no-backup         Skip SQLite backup
  --dry-run           Embed and validate only; do not write the database
  --help              Show this message`)
}

async function main() {
	if (hasFlag("--help")) {
		usage()
		return
	}

	const dbPath = expandPath(argValue("--db", process.env.OM_DB_PATH || "~/.assistant/openmemory.sqlite"))
	const baseUrl = argValue("--base-url", process.env.OM_OPENAI_BASE_URL || "http://127.0.0.1:8091/v1")
	const model = argValue("--model", process.env.OM_OPENAI_MODEL || "embeddinggemma")
	const apiKey = process.env.OM_OPENAI_API_KEY || process.env.OPENAI_API_KEY || "local"
	const dim = Number(argValue("--dim", process.env.OM_VEC_DIM || "768"))
	const batchSize = Number(argValue("--batch-size", process.env.OM_REEMBED_BATCH_SIZE || "16"))
	const timeoutMs = Number(argValue("--timeout-ms", process.env.OM_EMBED_TIMEOUT_MS || "120000"))
	const dryRun = hasFlag("--dry-run")
	const noBackup = hasFlag("--no-backup")

	if (!Number.isInteger(dim) || dim <= 0) throw new Error(`Invalid dimension: ${dim}`)
	if (!Number.isInteger(batchSize) || batchSize <= 0) throw new Error(`Invalid batch size: ${batchSize}`)

	const db = new Database(dbPath)
	db.pragma("journal_mode = WAL")

	const memories = db
		.prepare("select id,user_id,content,primary_sector from memories order by created_at asc, id asc")
		.all()
	const sectorRows = db.prepare("select id,sector from vectors order by id asc, sector asc").all()
	const sectorsById = new Map()
	for (const row of sectorRows) {
		const sectors = sectorsById.get(row.id) || []
		sectors.push(row.sector)
		sectorsById.set(row.id, sectors)
	}

	if (!memories.length) {
		console.log(`No memories found in ${dbPath}`)
		db.close()
		return
	}

	const tasks = []
	for (const memory of memories) {
		const sectors = uniqueSectors(memory.primary_sector, sectorsById.get(memory.id) || [])
		for (const sector of sectors) tasks.push({ memory, sector })
	}

	console.log(`Embedding ${tasks.length} sector vectors for ${memories.length} memories with ${model} (${dim}d)`)
	const config = { baseUrl, apiKey, model, dim, timeoutMs }
	const embeddingsById = new Map()

	for (let offset = 0; offset < tasks.length; offset += batchSize) {
		const batch = tasks.slice(offset, offset + batchSize)
		const vectors = await embedBatch(config, batch.map((task) => task.memory.content))
		for (let i = 0; i < batch.length; i++) {
			const task = batch[i]
			const items = embeddingsById.get(task.memory.id) || []
			items.push({ sector: task.sector, vector: vectors[i] })
			embeddingsById.set(task.memory.id, items)
		}
		console.log(`Embedded ${Math.min(offset + batch.length, tasks.length)}/${tasks.length}`)
	}

	const meanById = new Map()
	for (const memory of memories) {
		const embeddings = embeddingsById.get(memory.id)
		if (!embeddings?.length) throw new Error(`No embeddings generated for memory ${memory.id}`)
		meanById.set(memory.id, meanVector(embeddings))
	}

	if (dryRun) {
		console.log("Dry run complete; database was not modified")
		db.close()
		return
	}

	if (!noBackup) {
		db.pragma("wal_checkpoint(TRUNCATE)")
		const stamp = new Date().toISOString().replace(/[:.]/g, "-")
		const backupPath = `${dbPath}.backup-${stamp}`
		await db.backup(backupPath)
		console.log(`Created backup at ${backupPath}`)
	}

	const write = db.transaction(() => {
		db.prepare("delete from vectors").run()
		db.prepare("delete from waypoints").run()

		const insertVector = db.prepare(
			"insert into vectors(id,sector,user_id,v,dim) values(?,?,?,?,?)"
		)
		const updateMean = db.prepare(
			"update memories set mean_dim=?,mean_vec=?,compressed_vec=null where id=?"
		)
		const insertWaypoint = db.prepare(
			"insert or replace into waypoints(src_id,dst_id,user_id,weight,created_at,updated_at) values(?,?,?,?,?,?)"
		)

		for (const memory of memories) {
			for (const item of embeddingsById.get(memory.id)) {
				insertVector.run(memory.id, item.sector, memory.user_id || "anonymous", vectorToBuffer(item.vector), dim)
			}
			updateMean.run(dim, vectorToBuffer(meanById.get(memory.id)), memory.id)
		}

		const now = Date.now()
		for (const memory of memories) {
			const userId = memory.user_id || "anonymous"
			const source = meanById.get(memory.id)
			let best = null
			for (const candidate of memories) {
				if (candidate.id === memory.id) continue
				if ((candidate.user_id || "anonymous") !== userId) continue
				const similarity = cosine(source, meanById.get(candidate.id))
				if (!best || similarity > best.similarity) best = { id: candidate.id, similarity }
			}
			if (best) {
				insertWaypoint.run(memory.id, best.id, userId, best.similarity, now, now)
			} else {
				insertWaypoint.run(memory.id, memory.id, userId, 1, now, now)
			}
		}
	})

	write()
	db.pragma("wal_checkpoint(TRUNCATE)")
	db.close()

	console.log(`Re-embedded ${memories.length} memories and rebuilt ${memories.length} waypoints in ${dirname(dbPath)}`)
}

main().catch((err) => {
	console.error(err?.stack || err?.message || err)
	process.exit(1)
})
