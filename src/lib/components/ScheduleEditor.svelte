<script lang="ts">
	type SchedulePolicy = {
		staleAfterSeconds?: number
		runWhen?: "idle" | "immediate"
		priority?: number
	}

	type ScheduleMode = "off" | "cron" | "interval"

	let {
		schedule,
		schedulePolicy,
		onUpdate,
	}: {
		schedule: string | null
		schedulePolicy?: SchedulePolicy
		onUpdate: (next: { schedule: string | null; schedulePolicy?: SchedulePolicy }) => void
	} = $props()

	const DEFAULT_CRON = "0 9 * * *"
	const DEFAULT_INTERVAL_SECONDS = 12 * 60 * 60

	function ordinal(n: number): string {
		const s = ["th", "st", "nd", "rd"]
		const v = n % 100
		return n + (s[(v - 20) % 10] || s[v] || s[0])
	}

	const MINUTE_OPTS = [
		{ v: "*",  d: "every minute" },
		{ v: "0",  d: ":00" },
		{ v: "5",  d: ":05" },
		{ v: "10", d: ":10" },
		{ v: "15", d: ":15" },
		{ v: "20", d: ":20" },
		{ v: "30", d: ":30" },
		{ v: "45", d: ":45" },
	]

	const HOUR_OPTS = [
		{ v: "*",  d: "every hour" },
		{ v: "0",  d: "midnight" },
		{ v: "1",  d: "1 AM" },
		{ v: "2",  d: "2 AM" },
		{ v: "3",  d: "3 AM" },
		{ v: "4",  d: "4 AM" },
		{ v: "5",  d: "5 AM" },
		{ v: "6",  d: "6 AM" },
		{ v: "7",  d: "7 AM" },
		{ v: "8",  d: "8 AM" },
		{ v: "9",  d: "9 AM" },
		{ v: "10", d: "10 AM" },
		{ v: "11", d: "11 AM" },
		{ v: "12", d: "noon" },
		{ v: "13", d: "1 PM" },
		{ v: "14", d: "2 PM" },
		{ v: "15", d: "3 PM" },
		{ v: "16", d: "4 PM" },
		{ v: "17", d: "5 PM" },
		{ v: "18", d: "6 PM" },
		{ v: "19", d: "7 PM" },
		{ v: "20", d: "8 PM" },
		{ v: "21", d: "9 PM" },
		{ v: "22", d: "10 PM" },
		{ v: "23", d: "11 PM" },
	]

	const DOM_OPTS = [
		{ v: "*", d: "every day" },
		...Array.from({ length: 31 }, (_, i) => ({ v: String(i + 1), d: ordinal(i + 1) })),
	]

	const MONTH_OPTS = [
		{ v: "*",  d: "every month" },
		{ v: "1",  d: "January" },
		{ v: "2",  d: "February" },
		{ v: "3",  d: "March" },
		{ v: "4",  d: "April" },
		{ v: "5",  d: "May" },
		{ v: "6",  d: "June" },
		{ v: "7",  d: "July" },
		{ v: "8",  d: "August" },
		{ v: "9",  d: "September" },
		{ v: "10", d: "October" },
		{ v: "11", d: "November" },
		{ v: "12", d: "December" },
	]

	const DOW_OPTS = [
		{ v: "*", d: "every day" },
		{ v: "0", d: "Sunday" },
		{ v: "1", d: "Monday" },
		{ v: "2", d: "Tuesday" },
		{ v: "3", d: "Wednesday" },
		{ v: "4", d: "Thursday" },
		{ v: "5", d: "Friday" },
		{ v: "6", d: "Saturday" },
	]

	let intervalSeconds = $derived(schedulePolicy?.staleAfterSeconds ?? DEFAULT_INTERVAL_SECONDS)
	let intervalDays = $derived(Math.floor(intervalSeconds / 86400))
	let intervalHours = $derived(Math.floor((intervalSeconds % 86400) / 3600))
	let intervalMinutes = $derived(Math.floor((intervalSeconds % 3600) / 60))

	let mode = $derived<ScheduleMode>(
		schedule?.trim()
			? "cron"
			: (schedulePolicy?.staleAfterSeconds ?? 0) > 0
				? "interval"
				: "off"
	)

	let cronParts = $derived(
		schedule?.trim() && schedule.trim().split(/\s+/).length === 5
			? schedule.trim().split(/\s+/)
			: DEFAULT_CRON.split(" ")
	)

	function emit(nextSchedule: string | null, nextPolicy?: SchedulePolicy) {
		onUpdate({
			schedule: nextSchedule,
			schedulePolicy: nextPolicy && Object.keys(nextPolicy).length > 0 ? nextPolicy : undefined,
		})
	}

	function setMode(next: ScheduleMode) {
		if (next === "off") {
			emit(null, undefined)
		} else if (next === "cron") {
			emit(schedule?.trim() || DEFAULT_CRON, undefined)
		} else {
			emit(null, {
				...(schedulePolicy ?? {}),
				staleAfterSeconds: Math.max(1, Math.floor(schedulePolicy?.staleAfterSeconds ?? DEFAULT_INTERVAL_SECONDS)),
				runWhen: schedulePolicy?.runWhen ?? "idle",
			})
		}
	}

	function getPartValues(index: number): Set<string> {
		const part = cronParts[index]
		if (!part || part === "*") return new Set(["*"])
		return new Set(part.split(",").filter(Boolean))
	}

	function toggleCronValue(index: number, value: string, checked: boolean) {
		const vals = getPartValues(index)
		if (value === "*") {
			vals.clear()
			vals.add("*")
		} else if (checked) {
			vals.delete("*")
			vals.add(value)
		} else {
			vals.delete(value)
			if (vals.size === 0) vals.add("*")
		}
		const parts = [...cronParts]
		parts[index] = vals.has("*") ? "*" : [...vals].sort((a, b) => parseInt(a) - parseInt(b)).join(",")
		emit(parts.join(" "), undefined)
	}

	function setCronRaw(value: string) {
		emit(value.trim() || DEFAULT_CRON, undefined)
	}

	function setIntervalSeconds(value: number) {
		const seconds = Math.max(1, Math.floor(Number.isFinite(value) ? value : DEFAULT_INTERVAL_SECONDS))
		emit(null, { ...(schedulePolicy ?? {}), staleAfterSeconds: seconds, runWhen: schedulePolicy?.runWhen ?? "idle" })
	}

	function setIntervalParts(parts: { days?: number; hours?: number; minutes?: number }) {
		const pick = (v: number | undefined, fallback: number) =>
			v !== undefined && Number.isFinite(v) ? Math.max(0, Math.floor(v)) : fallback
		const days = pick(parts.days, intervalDays)
		const hours = pick(parts.hours, intervalHours)
		const minutes = pick(parts.minutes, intervalMinutes)
		setIntervalSeconds(days * 86400 + hours * 3600 + minutes * 60)
	}

	function setRunWhen(value: string) {
		const runWhen = value === "immediate" ? "immediate" : "idle"
		emit(null, {
			...(schedulePolicy ?? {}),
			staleAfterSeconds: Math.max(1, Math.floor(schedulePolicy?.staleAfterSeconds ?? DEFAULT_INTERVAL_SECONDS)),
			runWhen,
		})
	}

	function setPriority(value: number) {
		const priority = Math.max(-1000, Math.min(1000, Math.floor(Number.isFinite(value) ? value : 0)))
		emit(null, {
			...(schedulePolicy ?? {}),
			staleAfterSeconds: Math.max(1, Math.floor(schedulePolicy?.staleAfterSeconds ?? DEFAULT_INTERVAL_SECONDS)),
			runWhen: schedulePolicy?.runWhen ?? "idle",
			priority,
		})
	}

	function simpleCronPart(part: string): boolean {
		return part === "*" || /^\d+(,\d+)*$/.test(part)
	}

	function describeCron(parts: string[]): string {
		if (!parts.every(simpleCronPart)) return "custom cron expression"
		const [min, hour, dom, month, dow] = parts
		const DOW_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
		const MON_NAMES = ["", "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
		const fmt = (h: number) => {
			const h12 = h === 0 ? 12 : h > 12 ? h - 12 : h
			return `${h12}${h < 12 ? "am" : "pm"}`
		}

		if (parts.every(p => p === "*")) return "every minute"

		let time = ""
		if (min !== "*" && hour !== "*") {
			const hs = hour.split(",")
			const ms = min.split(",")
			if (hs.length === 1 && ms.length === 1) {
				const h = parseInt(hs[0])
				const m = parseInt(ms[0])
				const h12 = h === 0 ? 12 : h > 12 ? h - 12 : h
				time = `at ${h12}:${m.toString().padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`
			} else {
				time = `at :${ms.map(m => m.padStart(2, "0")).join("/")} past ${hs.map(h => fmt(parseInt(h))).join(" & ")}`
			}
		} else if (min !== "*") {
			time = `at :${min.split(",").map(m => m.padStart(2, "0")).join("/")} past every hour`
		} else if (hour !== "*") {
			time = `every minute of ${hour.split(",").map(h => fmt(parseInt(h))).join(" & ")}`
		} else {
			time = "every minute"
		}

		const dayPart = dow !== "*"
			? dow.split(",").map(v => DOW_NAMES[parseInt(v)] ?? v).join(", ")
			: dom !== "*"
				? dom.split(",").map(v => ordinal(parseInt(v))).join(", ")
				: ""

		const monthPart = month !== "*"
			? month.split(",").map(v => MON_NAMES[parseInt(v)] ?? v).join(", ")
			: ""

		return [time, dayPart, monthPart].filter(Boolean).join(" · ")
	}
</script>

<div class="schedule-editor">
	<div class="schedule-mode" role="group" aria-label="Schedule mode">
		<button type="button" class:active={mode === "off"} onclick={() => setMode("off")}>off</button>
		<button type="button" class:active={mode === "cron"} onclick={() => setMode("cron")}>cron</button>
		<button type="button" class:active={mode === "interval"} onclick={() => setMode("interval")}>interval</button>
	</div>

	{#if mode === "cron"}
		<div class="cron-raw-row">
			<label>
				<span>cron</span>
				<input value={schedule ?? DEFAULT_CRON} oninput={(event) => setCronRaw(event.currentTarget.value)} />
			</label>
			<div class="cron-desc">
				<code>{schedule ?? DEFAULT_CRON}</code>
				<span>{describeCron(cronParts)}</span>
			</div>
		</div>
		<div class="cron-fields">
			{#each [
				{ label: "minute",       opts: MINUTE_OPTS, i: 0 },
				{ label: "hour",         opts: HOUR_OPTS,   i: 1 },
				{ label: "day of month", opts: DOM_OPTS,    i: 2 },
				{ label: "month",        opts: MONTH_OPTS,  i: 3 },
				{ label: "day of week",  opts: DOW_OPTS,    i: 4 },
			] as field}
				<div class="cron-field">
					<span class="cron-field-name">{field.label}</span>
					<div class="cron-opts">
						{#each field.opts as o}
							<label class="cron-opt" class:cron-opt-star={o.v === "*"} class:cron-opt-on={getPartValues(field.i).has(o.v)}>
								<input
									type="checkbox"
									checked={getPartValues(field.i).has(o.v)}
									onchange={(event) => toggleCronValue(field.i, o.v, event.currentTarget.checked)}
								/>
								<span class="co-val">{o.v === "*" ? "*" : o.v}</span>
								<span class="co-desc">{o.d}</span>
							</label>
						{/each}
					</div>
				</div>
			{/each}
		</div>
	{:else if mode === "interval"}
		<div class="interval-grid">
			<label>
				<span>days</span>
				<input
					type="number"
					min="0"
					step="1"
					value={intervalDays}
					oninput={(event) => setIntervalParts({ days: Number(event.currentTarget.value) })}
				/>
			</label>
			<label>
				<span>hours</span>
				<input
					type="number"
					min="0"
					max="23"
					step="1"
					value={intervalHours}
					oninput={(event) => setIntervalParts({ hours: Number(event.currentTarget.value) })}
				/>
			</label>
			<label>
				<span>minutes</span>
				<input
					type="number"
					min="0"
					max="59"
					step="1"
					value={intervalMinutes}
					oninput={(event) => setIntervalParts({ minutes: Number(event.currentTarget.value) })}
				/>
			</label>
			<label>
				<span>run when</span>
				<select value={schedulePolicy?.runWhen ?? "idle"} onchange={(event) => setRunWhen(event.currentTarget.value)}>
					<option value="idle">idle</option>
					<option value="immediate">immediate</option>
				</select>
			</label>
			<label>
				<span>priority</span>
				<input
					type="number"
					step="1"
					value={schedulePolicy?.priority ?? 0}
					oninput={(event) => setPriority(Number(event.currentTarget.value))}
				/>
			</label>
		</div>
	{/if}
</div>

<style>
	.schedule-editor {
		display: grid;
		gap: 0.6rem;
		min-width: 0;
	}

	.schedule-mode {
		display: flex;
		flex-wrap: wrap;
		gap: 0.35rem;
	}

	button,
	input,
	select {
		border: 1px solid var(--border, #1a4a1a);
		border-radius: 6px;
		background: var(--control-bg, #101610);
		color: var(--text, #33ff33);
		font: inherit;
	}

	button {
		cursor: pointer;
		padding: 0.25rem 0.5rem;
		white-space: nowrap;
	}

	button:hover,
	button.active {
		border-color: var(--accent, #33ff33);
	}

	button.active {
		background: var(--active-bg, #17251b);
	}

	label {
		display: grid;
		gap: 0.25rem;
		min-width: 0;
	}

	label span,
	.cron-field-name {
		color: var(--muted, #1a8a1a);
		font-size: 0.75rem;
		text-transform: uppercase;
	}

	input,
	select {
		width: 100%;
		min-width: 0;
		padding: 0.35rem 0.45rem;
	}

	.cron-raw-row,
	.interval-grid {
		display: grid;
		grid-template-columns: minmax(180px, 260px) minmax(0, 1fr);
		gap: 0.6rem;
		align-items: end;
	}

	.interval-grid {
		grid-template-columns: repeat(3, minmax(120px, 1fr));
		align-items: start;
	}

	.cron-desc {
		display: flex;
		align-items: center;
		gap: 0.5rem;
		min-width: 0;
		color: var(--muted, #1a8a1a);
		font-size: 0.85rem;
	}

	.cron-desc code {
		display: inline-block;
		overflow-wrap: anywhere;
		border: 1px solid var(--border, #1a4a1a);
		border-radius: 6px;
		background: var(--control-bg, #101610);
		color: var(--text, #33ff33);
		padding: 0.35rem 0.45rem;
	}

	.cron-fields {
		display: grid;
		gap: 0.5rem;
	}

	.cron-field {
		display: grid;
		grid-template-columns: minmax(92px, 120px) minmax(0, 1fr);
		gap: 0.5rem;
		align-items: start;
	}

	.cron-opts {
		display: flex;
		flex-wrap: wrap;
		gap: 0.25rem;
	}

	.cron-opt {
		display: inline-flex;
		align-items: center;
		gap: 0.25rem;
		min-width: 0;
		border: 1px solid var(--border, #1a4a1a);
		border-radius: 6px;
		padding: 0.2rem 0.35rem;
		background: var(--control-bg, #101610);
		cursor: pointer;
	}

	.cron-opt input {
		position: absolute;
		opacity: 0;
		pointer-events: none;
	}

	.cron-opt-on {
		border-color: var(--accent, #33ff33);
		background: var(--active-bg, #17251b);
	}

	.co-val {
		min-width: 1.8rem;
		color: var(--text, #33ff33);
		font-size: 0.8rem;
		text-align: center;
	}

	.co-desc {
		color: var(--muted, #1a8a1a);
		font-size: 0.75rem;
		text-transform: none;
	}

	@media (max-width: 760px) {
		.cron-raw-row,
		.interval-grid,
		.cron-field {
			grid-template-columns: 1fr;
		}
	}
</style>
