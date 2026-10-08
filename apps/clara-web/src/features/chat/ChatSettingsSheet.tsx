import type { VoiceListeningMode } from "@clara/shared"
import { Checkbox, Select, Sheet, Slider, Text } from "@/ui"

export interface ChatSettingsSheetProps {
	ttsEnabled: boolean
	listeningMode: VoiceListeningMode
	voiceDisabled: boolean
	onTtsChange: (enabled: boolean) => void
	onListeningChange: (mode: VoiceListeningMode) => void
	opened: boolean
	onClose: () => void
	temperature: number
	onTemperatureChange: (value: number) => void
	temperatureDisabled: boolean
	contextDetail: string
	models: string[]
	defaultModel: string
	onSelectModel: (model: string) => void
}

/** Bottom sheet consolidating the per-chat controls: temperature, context, model. */
export function ChatSettingsSheet({
	ttsEnabled,
	listeningMode,
	voiceDisabled,
	onTtsChange,
	onListeningChange,
	opened,
	onClose,
	temperature,
	onTemperatureChange,
	temperatureDisabled,
	contextDetail,
	models,
	defaultModel,
	onSelectModel,
}: ChatSettingsSheetProps) {
	return (
		<Sheet opened={opened} onClose={onClose} position="bottom" size="auto" title="Chat settings" withCloseButton>
			<div className="chat-settings">
				<section className="chat-settings-block">
					<Checkbox
						label="Use TTS on this chat"
						checked={ttsEnabled}
						onChange={onTtsChange}
						disabled={voiceDisabled}
					/>
					<Text size="sm" tone="dimmed">
						Tell Clara you prefer audio replies. She chooses when to generate speech. Playback follows
						Settings.
					</Text>
					<Select
						label="Wake word"
						value={listeningMode}
						onChange={(value) => onListeningChange(value as VoiceListeningMode)}
						disabled={voiceDisabled}
						data={[
							{ value: "disabled", label: "Disabled" },
							{ value: "wake", label: "Enabled" },
							{ value: "always-on", label: "Always-on" },
						]}
					/>
					<Text size="sm" tone="dimmed">
						Always-on streams speech and sends each utterance after a pause, without a wake word. Use the
						top-bar microphone to choose the listening chat. Enabling another chat switches listening to it.
						Microphone and wake phrase are configured in Settings.
					</Text>
				</section>
				<section className="chat-settings-block">
					<div className="chat-settings-label">
						<Text size="sm" weight={700}>
							Temperature
						</Text>
						<Text size="sm" tone="dimmed" className="mono-value">
							{temperature.toFixed(2)}
						</Text>
					</div>
					<Slider
						aria-label="Temperature"
						value={temperature}
						onChange={onTemperatureChange}
						min={0}
						max={2}
						step={0.05}
						disabled={temperatureDisabled}
					/>
				</section>

				<section className="chat-settings-block">
					<Text size="sm" weight={700}>
						Context
					</Text>
					<Text size="sm" tone="dimmed">
						{contextDetail}
					</Text>
				</section>

				<section className="chat-settings-block">
					<Text size="sm" weight={700}>
						Model
					</Text>
					<div className="chat-settings-models">
						{models.length === 0 ? (
							<Text size="sm" tone="dimmed">
								No models reported by the configured endpoint.
							</Text>
						) : null}
						{models.map((model) => (
							<button
								key={model}
								type="button"
								className={model === defaultModel ? "slash-row selected" : "slash-row"}
								onClick={() => onSelectModel(model)}
							>
								<Text size="sm" weight={600} lineClamp={1}>
									{model}
								</Text>
								<Text size="xs" tone="dimmed">
									{model === defaultModel ? "active" : "available"}
								</Text>
							</button>
						))}
					</div>
				</section>
			</div>
		</Sheet>
	)
}
