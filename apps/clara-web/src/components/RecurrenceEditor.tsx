import { Button, Select, Text, TextInput } from "../ui"
import { useState } from "react"

type Rule = Record<string, unknown> & {
	frequency?: string
	interval?: number
	count?: number
	until?: string
	firstDayOfWeek?: string
}
function listValues(text: string, strings: boolean): (string | number)[] | undefined {
	const parts = text
		.split(",")
		.map((n) => n.trim())
		.filter(Boolean)
	return parts.length ? parts.map((n) => (strings ? n : Number(n))) : undefined
}
function ListField({
	value,
	label,
	hint,
	strings = false,
	onChange,
}: {
	value: unknown
	label: string
	hint: string
	strings?: boolean
	onChange: (text: string) => void
}) {
	const formatted = Array.isArray(value) ? value.join(", ") : ""
	const signature = JSON.stringify(value)
	const [draft, setDraft] = useState({ signature, text: formatted })
	if (draft.signature !== signature) setDraft({ signature, text: formatted })
	return (
		<TextInput
			label={label}
			placeholder={hint + "; comma separated"}
			value={draft.text}
			onChange={(next) => {
				const values = listValues(next, strings)
				setDraft({ signature: JSON.stringify(values), text: next })
				onChange(next)
			}}
		/>
	)
}
const frequencies = ["yearly", "monthly", "weekly", "daily", "hourly", "minutely", "secondly"]
const days = [
	{ value: "mo", label: "Monday" },
	{ value: "tu", label: "Tuesday" },
	{ value: "we", label: "Wednesday" },
	{ value: "th", label: "Thursday" },
	{ value: "fr", label: "Friday" },
	{ value: "sa", label: "Saturday" },
	{ value: "su", label: "Sunday" },
]
const filters = [
	["byMonth", "Months", "1–12"],
	["byMonthDay", "Days of month", "1–31 or -1 for the last day"],
	["byYearDay", "Days of year", "1–366 or negative from year's end"],
	["byWeekNo", "Week numbers", "1–53 or negative from year's end"],
	["byHour", "Hours", "0–23"],
	["byMinute", "Minutes", "0–59"],
	["bySecond", "Seconds", "0–60"],
	["bySetPosition", "Positions in each period", "1 for first, -1 for last"],
] as const

/** Shared by event, todo and automation editors. Values stay structured; no
 * separate JSON editor or reduced recurrence dialect exists in the UI. */
export function RecurrenceEditor({
	value,
	onChange,
	disabled = false,
	label = "Repeat",
}: {
	value: Rule | null
	onChange: (value: Rule | null) => void
	disabled?: boolean
	label?: string
}) {
	const update = (key: string, next: unknown) => {
		if (!value) return
		const result = { ...value }
		if (next === undefined || (Array.isArray(next) && next.length === 0) || (next === "" && key !== "until"))
			delete result[key]
		else result[key] = next
		onChange(result)
	}
	const weekdayRows = (value?.byDay ?? []) as { day: string; nthOfPeriod?: number }[]
	const ending = value?.count !== undefined ? "count" : value && Object.hasOwn(value, "until") ? "until" : "forever"
	return (
		<fieldset disabled={disabled} style={{ border: 0, padding: 0, margin: 0, display: "grid", gap: "0.75rem" }}>
			<Select
				label={label}
				value={String(value?.frequency ?? "none")}
				disabled={disabled}
				onChange={(frequency) =>
					onChange(frequency === "none" ? null : { ...value, "@type": "RecurrenceRule", frequency })
				}
				data={[
					{ value: "none", label: "Does not repeat" },
					...frequencies.map((frequency) => ({
						value: frequency,
						label: frequency[0].toUpperCase() + frequency.slice(1),
					})),
				]}
			/>
			{value && (
				<>
					<TextInput
						label="Every"
						type="number"
						value={String(value.interval ?? 1)}
						onChange={(n) => update("interval", n === "" ? undefined : Number(n))}
						required
					/>
					<Select
						label="Repeat ends"
						value={ending}
						data={[
							{ value: "forever", label: "Never" },
							{ value: "count", label: "After occurrences" },
							{ value: "until", label: "On date" },
						]}
						onChange={(end) => {
							const next = { ...value }
							delete next.count
							delete next.until
							if (end === "count") next.count = 1
							if (end === "until") next.until = ""
							onChange(next)
						}}
					/>
					{ending === "count" && (
						<TextInput
							label="Occurrences"
							type="number"
							value={String(value.count)}
							onChange={(n) => update("count", Number(n))}
							required
						/>
					)}
					{ending === "until" && (
						<TextInput
							label="Repeat through"
							type="datetime-local"
							value={String(value.until ?? "")}
							onChange={(n) => update("until", n)}
							required
						/>
					)}
					<details open={Object.keys(value).some((key) => key.startsWith("by") || key === "firstDayOfWeek")}>
						<summary>Advanced recurrence</summary>
						<div style={{ display: "grid", gap: "0.75rem", paddingTop: "0.75rem" }}>
							<Select
								label="Week starts on"
								value={String(value.firstDayOfWeek ?? "mo")}
								data={days}
								onChange={(day) => update("firstDayOfWeek", day)}
							/>
							{weekdayRows.map((row, index) => (
								<div
									key={index}
									style={{
										display: "grid",
										gridTemplateColumns: "1fr 1fr auto",
										gap: "0.5rem",
										alignItems: "end",
									}}
								>
									<Select
										label="Weekday"
										value={row.day}
										data={days}
										onChange={(day) =>
											update(
												"byDay",
												weekdayRows.map((r, i) => (i === index ? { ...r, day } : r)),
											)
										}
									/>
									<TextInput
										label="Nth weekday (optional)"
										type="number"
										placeholder="Any; 2 for second; -1 for last"
										value={row.nthOfPeriod === undefined ? "" : String(row.nthOfPeriod)}
										onChange={(n) =>
											update(
												"byDay",
												weekdayRows.map((r, i) =>
													i === index
														? {
																"@type": "NDay",
																day: r.day,
																...(n ? { nthOfPeriod: Number(n) } : {}),
															}
														: r,
												),
											)
										}
									/>
									<Button
										variant="light"
										onClick={() =>
											update(
												"byDay",
												weekdayRows.length === 1
													? undefined
													: weekdayRows.filter((_, i) => i !== index),
											)
										}
									>
										Remove weekday
									</Button>
								</div>
							))}
							<Button
								variant="light"
								onClick={() => update("byDay", [...weekdayRows, { "@type": "NDay", day: "mo" }])}
							>
								Add weekday
							</Button>
							{filters.map(([key, title, hint]) => (
								<ListField
									key={key}
									label={title}
									hint={hint}
									strings={key === "byMonth"}
									value={value[key]}
									onChange={(text) => update(key, listValues(text, key === "byMonth"))}
								/>
							))}
							<Text size="xs" tone="dimmed">
								Dates use the Gregorian calendar. Invalid generated dates and times are skipped.
							</Text>
						</div>
					</details>
				</>
			)}
		</fieldset>
	)
}
