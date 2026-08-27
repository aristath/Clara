package clara.app.ui.assistant

internal enum class AssistantVoicePhase {
	OFF,
	PREPARING,
	LISTENING,
	WAITING,
	SPEAKING,
	ERROR,
}

internal data class AssistantVoiceState(
	val phase: AssistantVoicePhase = AssistantVoicePhase.OFF,
	val message: String? = null,
) {
	val enabled: Boolean get() = phase != AssistantVoicePhase.OFF
}

internal interface AssistantVoiceInput {
	fun start(
		prefix: String,
		onPartial: (String) -> Unit,
		onFinal: (String) -> Unit,
		onError: (String) -> Unit,
	): Result<Unit>

	fun finish()
	fun cancel()
	fun destroy()
}

internal interface AssistantVoiceOutput {
	fun prepare(onComplete: (Result<Unit>) -> Unit)

	fun speak(
		text: String,
		onComplete: (Result<Unit>) -> Unit,
	)

	fun stop()
	fun destroy()
}

/**
 * Visible, turn-based voice conversation. Each recognition request ends before
 * Clara reasons or speaks; there is never an ambient, always-open microphone.
 */
internal class AssistantVoiceConversation(
	private val input: AssistantVoiceInput,
	private val output: AssistantVoiceOutput,
	private val onTranscript: (String) -> Unit,
	private val onSubmit: (String) -> Boolean,
	private val onState: (AssistantVoiceState) -> Unit,
) {
	var state: AssistantVoiceState = AssistantVoiceState()
		private set
	private var outputPrepared = false
	private var generation = 0L

	fun start(seed: String = "") {
		if (state.enabled) return
		generation += 1
		val expectedGeneration = generation
		setState(AssistantVoicePhase.PREPARING, "Preparing private voice…")
		output.prepare { result ->
			if (generation != expectedGeneration || !state.enabled) return@prepare
			result
				.onSuccess {
					outputPrepared = true
					listen(seed)
				}
				.onFailure { fail(offlineVoiceError(it)) }
		}
	}

	/** Primary microphone action for the current phase. */
	fun act(seed: String = "") {
		when (state.phase) {
			AssistantVoicePhase.OFF -> start(seed)
			AssistantVoicePhase.LISTENING -> input.finish()
			AssistantVoicePhase.SPEAKING -> {
				output.stop()
				listen(seed)
			}
			AssistantVoicePhase.ERROR -> if (outputPrepared) listen(seed) else restart(seed)
			AssistantVoicePhase.PREPARING,
			AssistantVoicePhase.WAITING,
			-> Unit
		}
	}

	/** Includes typed turns sent while voice conversation remains enabled. */
	fun waitForAssistant() {
		if (state.enabled) {
			input.cancel()
			output.stop()
			setState(AssistantVoicePhase.WAITING, "Waiting for Clara…")
		}
	}

	fun submissionFailed() {
		if (state.enabled) fail("Clara couldn’t queue that request. Tap the microphone to try again.")
	}

	fun assistantResponse(text: String) {
		if (state.phase != AssistantVoicePhase.WAITING) return
		val spoken = spokenAssistantText(text)
		if (spoken.isBlank()) return
		val expectedGeneration = generation
		setState(AssistantVoicePhase.SPEAKING, "Clara is speaking")
		output.speak(spoken) { result ->
			if (generation != expectedGeneration || !state.enabled) return@speak
			result.onSuccess { listen("") }.onFailure { fail("Clara couldn’t speak that response. Tap the microphone to continue.") }
		}
	}

	fun stop() {
		generation += 1
		input.cancel()
		output.stop()
		setState(AssistantVoicePhase.OFF)
	}

	fun destroy() {
		generation += 1
		input.destroy()
		output.destroy()
		outputPrepared = false
		setState(AssistantVoicePhase.OFF)
	}

	private fun restart(seed: String) {
		stop()
		start(seed)
	}

	private fun listen(seed: String) {
		if (!state.enabled) return
		input.cancel()
		val result =
			input.start(
				prefix = seed,
				onPartial = onTranscript,
				onFinal = { transcript ->
					onTranscript(transcript)
					if (onSubmit(transcript)) {
						setState(AssistantVoicePhase.WAITING, "Waiting for Clara…")
					} else {
						fail("Clara couldn’t queue that request. Tap the microphone to try again.")
					}
				},
				onError = ::fail,
			)
		result.onSuccess { setState(AssistantVoicePhase.LISTENING, "Listening…") }.onFailure { fail(it.message ?: speechUnavailableMessage()) }
	}

	private fun fail(message: String) {
		input.cancel()
		output.stop()
		setState(AssistantVoicePhase.ERROR, message)
	}

	private fun setState(
		phase: AssistantVoicePhase,
		message: String? = null,
	) {
		state = AssistantVoiceState(phase, message)
		onState(state)
	}
}

internal fun offlineVoiceError(error: Throwable): String =
	error.message?.takeIf(String::isNotBlank)
		?: "No offline speech voice is installed. Install an offline Android voice or continue with text."

internal fun speechUnavailableMessage(): String = "On-device speech recognition is unavailable. Type your request instead."

/** Compact prose for TTS: omit code, preserve link labels, and flatten Markdown structure. */
internal fun spokenAssistantText(markdown: String): String =
	markdown
		.replace(Regex("(?s)```.*?```"), " Code omitted. ")
		.replace(Regex("(?m)^ {4}.*$"), " Code omitted. ")
		.replace(Regex("!\\[([^]]*)]\\([^)]+\\)"), "$1")
		.replace(Regex("\\[([^]]+)]\\([^)]+\\)"), "$1")
		.replace(Regex("(?m)^#{1,6}\\s+"), "")
		.replace(Regex("(?m)^\\s*>\\s?"), "")
		.replace(Regex("(?m)^\\s*[-+*]\\s+"), "")
		.replace(Regex("(?m)^\\s*\\d+[.)]\\s+"), "")
		.replace('|', ' ')
		.replace(Regex("<[^>]+>"), " ")
		.replace(Regex("[*_~`]"), "")
		.replace(Regex("\\s+"), " ")
		.trim()
