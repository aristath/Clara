import { useState, type Dispatch, type SetStateAction } from "react"
import { clara } from "../client"
import type { CalendarEventInput, EventDateParts, NativeEventSchedule } from "@clara/shared"
import { Button, Checkbox, TextInput } from "../ui"
import { RecurrenceEditor } from "./RecurrenceEditor"

const pad = (n: number, width = 2) => String(n).padStart(width, "0")
export function timeInputValue(at: { hour?: number; minute?: number; second?: number; millisecond?: number }): string {
	if (at.hour === undefined) return ""
	return (
		pad(at.hour) +
		":" +
		pad(at.minute ?? 0) +
		(at.second !== undefined || at.millisecond !== undefined ? ":" + pad(at.second ?? 0) : "") +
		(at.millisecond !== undefined ? "." + pad(at.millisecond, 3) : "")
	)
}
export function timeInputParts(
	value: string,
): Pick<EventDateParts, "hour" | "minute" | "second" | "millisecond"> | null {
	const match = /^(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/.exec(value)
	if (!match) return null
	return {
		hour: +match[1],
		minute: +match[2],
		...(match[3] ? { second: +match[3] } : {}),
		...(match[4] ? { millisecond: +match[4].padEnd(3, "0") } : {}),
	}
}
export function dateInputValue(at: EventDateParts): string {
	return (
		pad(at.year, 4) +
		"-" +
		pad(at.month) +
		"-" +
		pad(at.day) +
		"T" +
		pad(at.hour ?? 0) +
		":" +
		pad(at.minute ?? 0) +
		":" +
		pad(at.second ?? 0) +
		"." +
		pad(at.millisecond ?? 0, 3)
	)
}
export function dateInputParts(value: string, zone?: string): EventDateParts | null {
	const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/.exec(value)
	if (!match) return null
	return {
		year: +match[1],
		month: +match[2],
		day: +match[3],
		hour: +match[4],
		minute: +match[5],
		...(match[6] ? { second: +match[6] } : {}),
		...(match[7] ? { millisecond: +match[7].padEnd(3, "0") } : {}),
		...(zone ? { timeZone: zone } : {}),
	}
}
function DateFields({
	at,
	onChange,
	label,
}: {
	at: EventDateParts
	onChange: (at: EventDateParts) => void
	label: string
}) {
	return (
		<div style={{ display: "grid", gap: "0.5rem" }}>
			<TextInput
				label={label}
				type="datetime-local"
				step="any"
				value={dateInputValue(at)}
				onChange={(value) => {
					const next = dateInputParts(value, at.timeZone)
					if (next) onChange(next)
				}}
				required
			/>
		</div>
	)
}
export function EventScheduleEditor({
	value,
	onChange,
	anchor,
	timeZone,
}: {
	value: NativeEventSchedule
	onChange: Dispatch<SetStateAction<NativeEventSchedule>>
	anchor: EventDateParts
	timeZone: string
}) {
	const [error, setError] = useState("")
	const update = (patch: Partial<NativeEventSchedule>) => onChange((current) => ({ ...current, ...patch }))
	return (
		<details>
			<summary>Occurrence additions and exceptions</summary>
			<div style={{ display: "grid", gap: "1rem", paddingTop: "0.75rem" }}>
				{(["additionalDates", "excludedDates"] as const).map((field) => (
					<section key={field}>
						{(value[field] ?? []).map((at, index) => (
							<div key={index} style={{ display: "grid", gap: "0.5rem", marginBottom: "0.75rem" }}>
								<DateFields
									label={
										field === "additionalDates" ? "Additional occurrence" : "Excluded occurrence"
									}
									at={at}
									onChange={(next) =>
										update({ [field]: value[field]!.map((d, i) => (i === index ? next : d)) })
									}
								/>
								<Button
									variant="light"
									onClick={() => update({ [field]: value[field]!.filter((_, i) => i !== index) })}
								>
									Remove date
								</Button>
							</div>
						))}
						<Button
							variant="light"
							onClick={() => update({ [field]: [...(value[field] ?? []), { ...anchor }] })}
						>
							{field === "additionalDates" ? "Add occurrence" : "Exclude occurrence"}
						</Button>
					</section>
				))}
				{(["inclusionRules", "exclusionRules"] as const).map((field) => {
					const inclusion = field === "inclusionRules"
					const rules = value[field] ?? []
					return (
						<section key={field}>
							{rules.map((rule, index) => (
								<section key={index}>
									<RecurrenceEditor
										label={
											inclusion ? "Additional recurrence rule" : "Exclude matching occurrences"
										}
										value={rule}
										onChange={(next) =>
											update({
												[field]: next
													? rules.map((r, i) => (i === index ? next : r))
													: rules.filter((_, i) => i !== index),
											})
										}
									/>
									<Button
										variant="light"
										onClick={() => update({ [field]: rules.filter((_, i) => i !== index) })}
									>
										Remove {inclusion ? "inclusion" : "exclusion"} rule
									</Button>
								</section>
							))}
							<Button
								variant="light"
								onClick={() =>
									update({ [field]: [...rules, { "@type": "RecurrenceRule", frequency: "weekly" }] })
								}
							>
								Add {inclusion ? "inclusion" : "exclusion"} rule
							</Button>
						</section>
					)
				})}
				{(value.exceptions ?? []).map((exception, index) => {
					const set = (patch: Partial<typeof exception>) =>
						onChange((current) => ({
							...current,
							exceptions: current.exceptions!.map((e, i) => (i === index ? { ...e, ...patch } : e)),
						}))
					const replacement = exception.replacement
					const changeReplacement = (patch: Partial<CalendarEventInput>) =>
						set({ replacement: { ...replacement!, ...patch } })
					return (
						<section key={index} style={{ display: "grid", gap: "0.75rem" }}>
							<TextInput
								label="Original occurrence"
								type="datetime-local"
								step="any"
								required
								value={instantInputValue(exception.originalStart, timeZone)}
								onChange={(value) => {
									void clara.calendar.preview({ at: value }).then(
										(preview) => {
											set({ originalStart: preview.startEpochMs })
											setError("")
										},
										(cause) => setError(String(cause)),
									)
								}}
							/>
							<Checkbox
								label="Cancel this occurrence"
								checked={!replacement}
								onChange={(cancelled) =>
									set({
										replacement: cancelled
											? null
											: { title: "Moved occurrence", at: { ...anchor }, duration: "PT0S" },
									})
								}
							/>
							{replacement && (
								<>
									<TextInput
										label="Occurrence title"
										value={replacement.title}
										onChange={(title) => changeReplacement({ title })}
										required
									/>
									<TextInput
										label="Occurrence description"
										value={replacement.description ?? ""}
										onChange={(description) => changeReplacement({ description })}
									/>
									<DateFields
										label="Replacement date and time"
										at={replacement.at as EventDateParts}
										onChange={(at) => changeReplacement({ at })}
									/>
									<Checkbox
										label="Occurrence is all day"
										checked={replacement.allDay ?? false}
										onChange={(allDay) => changeReplacement({ allDay })}
									/>
									<TextInput
										label="Occurrence duration"
										value={replacement.duration ?? "PT0S"}
										onChange={(duration) => changeReplacement({ duration })}
										placeholder="PT1H or P1D"
									/>
								</>
							)}
							<Button
								variant="light"
								onClick={() => update({ exceptions: value.exceptions!.filter((_, i) => i !== index) })}
							>
								Restore original occurrence
							</Button>
						</section>
					)
				})}
				{error && <div role="alert">{error}</div>}
				<Button
					variant="light"
					onClick={() => {
						void (async () => {
							try {
								const preview = await clara.calendar.preview({ at: anchor })
								onChange((current) => ({
									...current,
									exceptions: [
										...(current.exceptions ?? []),
										{ originalStart: preview.startEpochMs },
									],
								}))
								setError("")
							} catch (cause) {
								setError(cause instanceof Error ? cause.message : String(cause))
							}
						})()
					}}
				>
					Add occurrence change
				</Button>
			</div>
		</details>
	)
}

export function instantDateParts(instant: number, timeZone: string): EventDateParts {
	const parts = new Intl.DateTimeFormat("en-GB", {
		timeZone,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		hourCycle: "h23",
	}).formatToParts(instant)
	const value = Object.fromEntries(parts.map(({ type, value }) => [type, value]))
	return { year: +value.year, month: +value.month, day: +value.day, hour: +value.hour, minute: +value.minute }
}

function instantInputValue(instant: number, timeZone: string): string {
	return dateInputValue(instantDateParts(instant, timeZone)).slice(0, 16)
}
