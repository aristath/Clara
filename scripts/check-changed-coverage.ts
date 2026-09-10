import { readFileSync } from "node:fs"
import { isAbsolute, relative, resolve } from "node:path"
import { spawnSync } from "node:child_process"

export interface UncoveredFile {
	file: string
	lines: number[]
}

export interface ChangedCoverageDependencies {
	git?: (root: string, args: string[]) => string
	readFile?: (path: string) => string
}

export function changedLinesFromDiff(diff: string): Map<string, Set<number>> {
	const changed = new Map<string, Set<number>>()
	let file: string | null = null
	for (const line of diff.split("\n")) {
		if (line.startsWith("+++ b/")) {
			file = line.slice(6)
			continue
		}
		if (!file || !line.startsWith("@@")) continue
		const match = /\+(\d+)(?:,(\d+))?/.exec(line)
		if (!match) continue
		const start = Number(match[1])
		const count = match[2] === undefined ? 1 : Number(match[2])
		const lines = changed.get(file) ?? new Set<number>()
		for (let offset = 0; offset < count; offset++) lines.add(start + offset)
		changed.set(file, lines)
	}
	return changed
}

export function uncoveredChangedLines(changed: Map<string, Set<number>>, lcov: string, root: string): UncoveredFile[] {
	const executable = new Map<string, Map<number, number>>()
	const records = new Set<string>()
	let current: string | null = null
	for (const line of lcov.split("\n")) {
		if (line.startsWith("SF:")) {
			const source = line.slice(3)
			current = normalizePath(isAbsolute(source) ? relative(root, source) : source)
			records.add(current)
			continue
		}
		if (!current || !line.startsWith("DA:")) continue
		const [lineNumber, hits] = line.slice(3).split(",", 2).map(Number)
		const counts = executable.get(current) ?? new Map<number, number>()
		counts.set(lineNumber, (counts.get(lineNumber) ?? 0) + hits)
		executable.set(current, counts)
	}

	const uncovered: UncoveredFile[] = []
	for (const [file, changedLines] of changed) {
		const normalized = normalizePath(file)
		const counts = executable.get(normalized)
		if (!records.has(normalized)) {
			uncovered.push({ file, lines: [...changedLines].sort((a, b) => a - b) })
			continue
		}
		if (!counts) continue
		const lines = [...changedLines].filter((line) => counts.has(line) && counts.get(line) === 0).sort(ascending)
		if (lines.length > 0) uncovered.push({ file, lines })
	}
	return uncovered.sort((a, b) => a.file.localeCompare(b.file))
}

function ascending(a: number, b: number): number {
	return a - b
}

export function runChangedCoverageGate(
	root = process.cwd(),
	lcovPath = "coverage/lcov.info",
	dependencies: ChangedCoverageDependencies = {},
): void {
	const runGit = dependencies.git ?? git
	const readFile = dependencies.readFile ?? ((path: string) => readFileSync(path, "utf8"))
	const diff = runGit(root, [
		"diff",
		"--unified=0",
		"--no-ext-diff",
		"HEAD",
		"--",
		"src",
		"apps",
		"packages",
		"scripts",
	])
	const changed = changedLinesFromDiff(diff)
	for (const file of [...changed.keys()]) if (!isCoveredSource(file)) changed.delete(file)
	for (const file of runGit(root, [
		"ls-files",
		"--others",
		"--exclude-standard",
		"--",
		"src",
		"apps",
		"packages",
		"scripts",
	])
		.split("\n")
		.filter(isCoveredSource)) {
		const lineCount = readFile(resolve(root, file)).split("\n").length
		changed.set(file, new Set(Array.from({ length: lineCount }, (_, index) => index + 1)))
	}
	const uncovered = uncoveredChangedLines(changed, readFile(resolve(root, lcovPath)), root)
	if (uncovered.length === 0) return
	throw new Error(
		`Changed executable lines without coverage:\n${uncovered.map((entry) => `${entry.file}:${entry.lines.join(",")}`).join("\n")}`,
	)
}

export function git(root: string, args: string[]): string {
	const result = spawnSync("git", args, { cwd: root, encoding: "utf8" })
	if (result.status !== 0) throw new Error(result.stderr.trim() || `git ${args.join(" ")} failed`)
	return result.stdout.trim()
}

function isCoveredSource(file: string): boolean {
	return /\.(?:ts|tsx)$/u.test(file) && !/\.(?:test|spec)\.(?:ts|tsx)$/u.test(file) && !file.endsWith(".d.ts")
}

function normalizePath(path: string): string {
	return path.replaceAll("\\", "/").replace(/^\.\//u, "")
}
