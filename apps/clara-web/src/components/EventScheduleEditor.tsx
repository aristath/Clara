import { useState, type Dispatch, type SetStateAction } from "react"
import { clara } from "../client"
import type { CalendarEventInput, EventDateParts, NativeEventSchedule } from "@clara/shared"
import { Button, Checkbox, TextInput } from "../ui"
import { RecurrenceEditor } from "./RecurrenceEditor"

import { dateInputValue, dateInputParts, instantInputValue } from "../features/calendar/date-input"
export {
	timeInputValue,
	timeInputParts,
	dateInputValue,
	dateInputParts,
	instantDateParts,
} from "../features/calendar/date-input"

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
