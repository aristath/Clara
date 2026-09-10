import { describe, expect, it } from "vitest"
import {
	changedLinesFromDiff,
	git,
	runChangedCoverageGate,
	uncoveredChangedLines,
} from "../../../../scripts/check-changed-coverage.ts"

describe("changed-line coverage gate", () => {
	it("parses modified and newly added line numbers from zero-context git diffs", () => {
		const diff = [
			"diff --git a/src/a.ts b/src/a.ts",
			"+++ b/src/a.ts",
			"@@ -2,0 +3,2 @@",
			"+first",
			"+second",
			"@@ -9 +11 @@",
			"-old",
			"+replacement",
		].join("\n")

		expect(changedLinesFromDiff(diff)).toEqual(new Map([["src/a.ts", new Set([3, 4, 11])]]))
	})

	it("reports only changed executable lines whose lcov count is zero", () => {
		const changed = new Map([
			["src/a.ts", new Set([3, 4, 5])],
			["src/type-only.ts", new Set([1])],
		])
		const lcov = [
			"SF:/repo/src/a.ts",
			"DA:3,1",
			"DA:4,0",
			"DA:5,0",
			"DA:9,0",
			"end_of_record",
			"SF:/repo/src/type-only.ts",
			"end_of_record",
		].join("\n")

		expect(uncoveredChangedLines(changed, lcov, "/repo")).toEqual([{ file: "src/a.ts", lines: [4, 5] }])
	})

	it("combines multiple lcov records for the same source file", () => {
		const changed = new Map([["src/a.ts", new Set([3, 4])]])
		const lcov = [
			"SF:/repo/src/a.ts",
			"DA:3,0",
			"DA:4,0",
			"end_of_record",
			"SF:/repo/src/a.ts",
			"DA:3,2",
			"DA:4,2",
			"end_of_record",
		].join("\n")

		expect(uncoveredChangedLines(changed, lcov, "/repo")).toEqual([])
	})

	it("executes git commands and reports command failures", () => {
		expect(git(process.cwd(), ["rev-parse", "--is-inside-work-tree"])).toBe("true")
		expect(() => git("/definitely/missing/clara-repository", ["status"])).toThrow()
	})

	it("fails changed source files that are missing from lcov", () => {
		const changed = new Map([["scripts/new-source.ts", new Set([2, 3])]])
		expect(uncoveredChangedLines(changed, "TN:\nend_of_record", "/repo")).toEqual([
			{ file: "scripts/new-source.ts", lines: [2, 3] },
		])
	})

	it("runs against tracked and untracked TypeScript sources", () => {
		const git = (_root: string, args: string[]) =>
			args[0] === "diff"
				? "+++ b/src/covered.ts\n@@ -0,0 +1 @@\n+run()"
				: "scripts/new.ts\napps/native.kt\nsrc/covered.test.ts"
		const readFile = (path: string) =>
			path.endsWith("lcov.info")
				? "SF:/repo/src/covered.ts\nDA:1,1\nend_of_record\nSF:/repo/scripts/new.ts\nDA:1,1\nend_of_record"
				: "run()"
		expect(() => runChangedCoverageGate("/repo", "coverage/lcov.info", { git, readFile })).not.toThrow()
	})

	it("reports uncovered lines from the complete gate", () => {
		expect(() =>
			runChangedCoverageGate("/repo", "coverage/lcov.info", {
				git: (_root, args) => (args[0] === "diff" ? "+++ b/src/a.ts\n@@ -0,0 +1 @@\n+run()" : ""),
				readFile: (path) => (path.endsWith("lcov.info") ? "SF:/repo/src/a.ts\nDA:1,0" : ""),
			}),
		).toThrow("src/a.ts:1")
	})
})
