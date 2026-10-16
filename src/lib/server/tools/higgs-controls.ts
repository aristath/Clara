export const higgsEmotions =
	"elation amusement enthusiasm determination pride contentment relief contemplation confusion surprise awe anger fear disgust bitterness sadness shame helplessness".split(
		" ",
	)
/** Inline emotion tags use the same supported catalog as the selector. */
export function validateHiggsText(text: string): void {
	for (const match of text.matchAll(/<\|emotion:([^|]+)\|>/gi))
		if (!higgsEmotions.includes(match[1].trim().toLowerCase()))
			throw new Error("Unsupported inline emotion")
}
export const higgsStyles = ["singing", "shouting", "whispering"]
export const higgsProsody =
	"speed_very_slow speed_slow speed_fast speed_very_fast pitch_low pitch_high expressive_high expressive_low".split(
		" ",
	)
