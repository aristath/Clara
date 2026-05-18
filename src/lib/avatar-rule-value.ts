import type { AvatarExpressionRule, AvatarValue } from "$lib/types/avatar"

export const AVATAR_RAMP_TICK_MS = 2000

export function avatarRuleValueAt(rule: AvatarExpressionRule, elapsedMs: number): AvatarValue {
	const durationMs = Math.max(0, rule.rampTimeSeconds * 1000)
	const progress = durationMs <= 0 ? 1 : Math.min(1, elapsedMs / durationMs)
	const min = interpolate(rule.rangeMin, rule.finalRangeMin, progress)
	const max = interpolate(rule.rangeMax, rule.finalRangeMax, progress)
	const low = roundIntensity(Math.min(min, max))
	const high = roundIntensity(Math.max(min, max))
	return low === high ? low : [low, high]
}

function interpolate(from: number, to: number, progress: number): number {
	return from + (to - from) * progress
}

function roundIntensity(value: number): number {
	return Math.max(0, Math.min(1, Math.round(value * 1000) / 1000))
}
