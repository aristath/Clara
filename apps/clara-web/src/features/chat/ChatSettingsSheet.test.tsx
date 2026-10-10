// @vitest-environment jsdom
import { act } from "react"
import { expect, it, vi } from "vitest"
import { renderUi } from "@/test/render"
import { ChatSettingsSheet } from "./ChatSettingsSheet"

Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: vi.fn() })

it("offers all three listening modes without a per-chat TTS toggle", async () => {
	const listening = vi.fn()
	const result = await renderUi(
		<ChatSettingsSheet
			opened
			onClose={() => undefined}
			listeningMode="disabled"
			voiceDisabled={false}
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
		expect(document.querySelector('input[type="checkbox"]')).toBeNull()
		expect(document.body.textContent).not.toContain("Use TTS on this chat")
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
