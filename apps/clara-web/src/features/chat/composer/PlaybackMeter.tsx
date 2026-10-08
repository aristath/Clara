import { usePlaybackLevel } from "../playback-level"

const thresholds = [-54, -42, -34, -28, -22, -16, -12, -8, -4, -1]

export function PlaybackMeter() {
	const { peak, available } = usePlaybackLevel()
	const db = peak > 0 ? 20 * Math.log10(peak) : -Infinity
	return (
		<div
			className="playback-meter"
			role="meter"
			aria-label="Clara playback level"
			aria-valuemin={-60}
			aria-valuemax={0}
			aria-valuenow={Math.max(-60, Math.round(db))}
			aria-valuetext={peak === 0 ? "Silent" : `${Math.round(db)} dBFS`}
			title={available ? "Clara playback level" : "Clara playback level unavailable"}
		>
			{thresholds.map((threshold, index) => (
				<span
					key={threshold}
					aria-hidden="true"
					className="playback-led"
					data-color={index < 5 ? "green" : index < 8 ? "yellow" : "red"}
					data-lit={db >= threshold}
				/>
			))}
		</div>
	)
}
