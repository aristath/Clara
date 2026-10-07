// @vitest-environment jsdom
import { act } from "react"
import { expect, it, vi } from "vitest"
import { renderUi } from "@/test/render"
import { ChatSettingsSheet } from "./ChatSettingsSheet"

Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: vi.fn() })

it("offers chat TTS and all three listening modes and sends changes to the chat callbacks", async () => {
	const tts = vi.fn(),
		listening = vi.fn()
	const result = await renderUi(
		<ChatSettingsSheet
			opened
			onClose={() => undefined}
			ttsEnabled={false}
			listeningMode="disabled"
			voiceDisabled={false}
			onTtsChange={tts}
			onListeningChange={listening}
			temperature={0.5}
			onTemperatureChange={() => undefined}
			temperatureDisabled={false}
			contextDetail=""
			models={[]}
			defaultModel=""
			onSelectModel={() => undefined}
		/>,
	)
	try {
		const checkbox = document.querySelector<HTMLInputElement>('input[type="checkbox"]')!
		expect(checkbox).not.toBeNull()
		await act(async () => {
			checkbox.click()
			await Promise.resolve()
		})
		expect(tts).toHaveBeenCalledWith(true)
		const select = document.querySelector<HTMLInputElement>('input[aria-haspopup="listbox"]')!
		await act(async () => {
			select.click()
			await Promise.resolve()
		})
		const options = [...document.querySelectorAll('[role="option"]')]
		expect(options.map((option) => option.textContent)).toEqual(["Disabled", "Enabled", "Always-on"])
		await act(async () => {
			;(options[2] as HTMLElement).click()
			await Promise.resolve()
		})
		expect(listening).toHaveBeenCalledWith("always-on")
	} finally {
		result.unmount()
	}
})
