#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import { homedir } from "node:os"

function usage() {
	console.error("Usage: node scripts/convert-pipelines-to-markdown.mjs [--remove-json] [--force] [file-or-dir ...]")
	process.exit(2)
}

const args = process.argv.slice(2)
let removeJson = false
let force = false
const targets = []
for (const arg of args) {
	if (arg === "--remove-json") removeJson = true
	else if (arg === "--force") force = true
	else if (arg.startsWith("--")) usage()
	else targets.push(arg)
}

function expandPath(path) {
	if (path === "~") return homedir()
	if (path.startsWith("~/")) return join(homedir(), path.slice(2))
	return path
}

function jsonFiles(path) {
	const expanded = resolve(expandPath(path))
	if (!existsSync(expanded)) return []
	if (expanded.endsWith(".json")) return [expanded]
	return readdirSync(expanded, { withFileTypes: true })
		.filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
		.map((entry) => join(expanded, entry.name))
		.sort((a, b) => a.localeCompare(b))
}

function formatScalar(value) {
	return typeof value === "number" || typeof value === "boolean" || value === null
		? String(value)
		: JSON.stringify(value ?? "")
}

function stepProps(step, parent, branch) {
	const props = { id: step.id }
	if (step.label) props.label = step.label
	if (parent) props.parent = parent
	if (branch) props.branch = branch
	if (Array.isArray(step.dependsOn) && step.dependsOn.length) props.dependsOn = step.dependsOn.join(", ")
	if (step.timeout !== undefined) props.timeout = step.timeout

	if (!step.type || step.type === "task") {
		props.task = step.task
		if (step.type === "task") props.type = "task"
		if (step.forEach) props.forEach = step.forEach
		for (const [key, value] of Object.entries(step.inputs ?? {})) {
			props[`input.${key}`] = value
		}
		return props
	}

	props.type = step.type
	if (step.type === "condition") {
		props.question = step.question
	} else if (step.type === "loop") {
		props.stepId = step.stepId
		props.parseAs = step.parseAs
		if (step.concurrency !== undefined) props.concurrency = step.concurrency
	} else if (step.type === "until") {
		props.condition = step.condition
		props.maxIterations = step.maxIterations
	} else if (step.type === "prompt" || step.type === "magi") {
		if (step.config?.outputType) props.output = step.config.outputType
	} else if (step.type === "shell" && step.config?.cwd) {
		props.cwd = step.config.cwd
	}
	return props
}

function inlineBody(step) {
	if ((step.type === "prompt" || step.type === "magi") && step.config?.prompt) return ["", step.config.prompt]
	if (step.type === "shell" && step.config?.command) return ["", "```bash", step.config.command, "```"]
	return []
}

function writeStep(lines, step, parent, branch) {
	lines.push("", "--- step")
	for (const [key, value] of Object.entries(stepProps(step, parent, branch))) {
		lines.push(`${key}: ${formatScalar(value)}`)
	}
	lines.push("---", ...inlineBody(step))

	if (step.type === "condition") {
		for (const child of step.yes ?? []) writeStep(lines, child, step.id, "yes")
		for (const child of step.no ?? []) writeStep(lines, child, step.id, "no")
	} else if (step.type === "loop" || step.type === "until") {
		for (const child of step.body ?? []) writeStep(lines, child, step.id)
	}
}

function pipelineMarkdown(pipeline) {
	const frontmatter = {
		name: pipeline.name,
		enabled: Boolean(pipeline.enabled),
		schedule: pipeline.schedule ?? null,
	}
	if (pipeline.description) frontmatter.description = pipeline.description
	if (pipeline.schedulePolicy?.staleAfterSeconds !== undefined) frontmatter.staleAfterSeconds = pipeline.schedulePolicy.staleAfterSeconds
	if (pipeline.schedulePolicy?.runWhen) frontmatter.runWhen = pipeline.schedulePolicy.runWhen
	if (pipeline.schedulePolicy?.priority !== undefined) frontmatter.priority = pipeline.schedulePolicy.priority

	const lines = ["---"]
	for (const [key, value] of Object.entries(frontmatter)) lines.push(`${key}: ${formatScalar(value)}`)
	lines.push("---")
	for (const step of pipeline.steps ?? []) writeStep(lines, step)
	return `${lines.join("\n")}\n`
}

let converted = 0
for (const target of targets.length ? targets : ["~/.assistant/pipelines"]) {
	for (const jsonFile of jsonFiles(target)) {
		const pipeline = JSON.parse(readFileSync(jsonFile, "utf8"))
		const id = pipeline.id || basename(jsonFile, ".json")
		const mdFile = join(dirname(jsonFile), `${id}.md`)
		if (existsSync(mdFile) && !force) {
			console.log(`skip ${mdFile} already exists`)
			continue
		}
		writeFileSync(mdFile, pipelineMarkdown({ ...pipeline, id }), "utf8")
		if (removeJson) unlinkSync(jsonFile)
		console.log(`${removeJson ? "converted" : "wrote"} ${jsonFile} -> ${mdFile}`)
		converted++
	}
}

console.log(`${converted} pipeline${converted === 1 ? "" : "s"} converted`)
