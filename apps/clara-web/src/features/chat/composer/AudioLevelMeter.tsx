import { Mic, Volume2 } from "lucide-react"

const thresholds = [-54, -42, -34, -28, -22, -16, -12, -8, -4, -1]

export function AudioLevelMeter({
	direction,
	peak,
	available,
}: {
	direction: "input" | "output"
	peak: number
	available: boolean
}) {
	const label = direction === "input" ? "Clara microphone level" : "Clara playback level"
	const db = peak > 0 ? 20 * Math.log10(peak) : -Infinity
	const Icon = direction === "input" ? Mic : Volume2
	return (
		<div
			className={`audio-level-meter ${direction === "input" ? "input-meter" : "playback-meter"}`}
			data-direction={direction}
			role="meter"
			aria-label={label}
			aria-valuemin={-60}
			aria-valuemax={0}
			aria-valuenow={Math.max(-60, Math.round(db))}
			aria-valuetext={peak === 0 ? "Silent" : `${Math.round(db)} dBFS`}
			title={available ? label : direction === "input" ? "Microphone inactive" : `${label} unavailable`}
		>
			<div className="audio-level-leds" aria-hidden="true">
				{thresholds.map((threshold, index) => (
					<span
						key={threshold}
						className={`audio-level-led ${direction === "input" ? "input-led" : "playback-led"}`}
						data-color={index < 5 ? "green" : index < 8 ? "yellow" : "red"}
						data-lit={db >= threshold}
					/>
				))}
			</div>
			<Icon size={10} aria-hidden="true" />
		</div>
	)
}
