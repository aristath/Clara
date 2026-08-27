package clara.app.ui.assistant

import android.content.Context
import android.media.AudioAttributes
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.speech.tts.Voice
import java.util.Locale
import java.util.concurrent.atomic.AtomicLong

internal class AssistantSpeechOutput(
	context: Context,
) : AssistantVoiceOutput {
	private val appContext = context.applicationContext
	private val main = Handler(Looper.getMainLooper())
	private val sequence = AtomicLong()
	private var engine: TextToSpeech? = null
	private var ready = false
	private var initializing = false
	private var initializationGeneration = 0L
	private val pendingPrepare = mutableListOf<(Result<Unit>) -> Unit>()
	private var activeBatchPrefix: String? = null
	private var activeFinalUtterance: String? = null
	private var activeCompletion: ((Result<Unit>) -> Unit)? = null

	override fun prepare(onComplete: (Result<Unit>) -> Unit) {
		if (ready) {
			onComplete(Result.success(Unit))
			return
		}
		pendingPrepare += onComplete
		if (initializing) return
		initializing = true
		initializationGeneration += 1
		val expectedGeneration = initializationGeneration
		engine =
			TextToSpeech(appContext) { status ->
				main.post {
					if (expectedGeneration == initializationGeneration) finishInitialization(status)
				}
			}
	}

	override fun speak(
		text: String,
		onComplete: (Result<Unit>) -> Unit,
	) {
		val tts = engine
		if (!ready || tts == null) {
			onComplete(Result.failure(IllegalStateException("Offline speech output is not ready.")))
			return
		}
		val chunks = splitSpeechText(text, TextToSpeech.getMaxSpeechInputLength())
		if (chunks.isEmpty()) {
			onComplete(Result.failure(IllegalArgumentException("Clara’s response contained no speakable text.")))
			return
		}
		stop()
		val batch = sequence.incrementAndGet().toString(36)
		val prefix = "clara-$batch-"
		activeBatchPrefix = prefix
		activeFinalUtterance = "$prefix${chunks.lastIndex}"
		activeCompletion = onComplete
		for ((index, chunk) in chunks.withIndex()) {
			val result =
				tts.speak(
					chunk,
					if (index == 0) TextToSpeech.QUEUE_FLUSH else TextToSpeech.QUEUE_ADD,
					Bundle(),
					"$prefix$index",
				)
			if (result == TextToSpeech.ERROR) {
				complete(Result.failure(IllegalStateException("Android’s offline voice rejected the response.")))
				return
			}
		}
	}

	override fun stop() {
		sequence.incrementAndGet()
		activeBatchPrefix = null
		activeFinalUtterance = null
		activeCompletion = null
		engine?.stop()
	}

	override fun destroy() {
		stop()
		ready = false
		initializing = false
		initializationGeneration += 1
		pendingPrepare.clear()
		engine?.shutdown()
		engine = null
	}

	private fun finishInitialization(status: Int) {
		initializing = false
		val tts = engine
		val result =
			if (status != TextToSpeech.SUCCESS || tts == null) {
				Result.failure(IllegalStateException("Android speech output could not start. Continue with text."))
			} else {
				configureOfflineVoice(tts)
			}
		ready = result.isSuccess
		if (result.isFailure) {
			tts?.shutdown()
			engine = null
		}
		val callbacks = pendingPrepare.toList()
		pendingPrepare.clear()
		callbacks.forEach { it(result) }
	}

	private fun configureOfflineVoice(tts: TextToSpeech): Result<Unit> =
		runCatching {
			val voice =
				selectOfflineVoice(tts.voices.orEmpty(), Locale.getDefault())
					?: error("No offline speech voice is installed. Install one in Android voice settings or continue with text.")
			check(tts.setVoice(voice) == TextToSpeech.SUCCESS) { "Android could not select its offline speech voice." }
			check(
				tts.setAudioAttributes(
					AudioAttributes
						.Builder()
						.setUsage(AudioAttributes.USAGE_ASSISTANT)
						.setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
						.build(),
				) == TextToSpeech.SUCCESS,
			) { "Android could not configure assistant speech audio." }
			tts.setOnUtteranceProgressListener(
				object : UtteranceProgressListener() {
					override fun onStart(utteranceId: String?) = Unit

					override fun onDone(utteranceId: String?) {
						main.post {
							if (utteranceId == activeFinalUtterance) complete(Result.success(Unit))
						}
					}

					@Suppress("OVERRIDE_DEPRECATION")
					override fun onError(utteranceId: String?) {
						main.post {
							val prefix = activeBatchPrefix
							if (prefix != null && utteranceId?.startsWith(prefix) == true) {
								complete(Result.failure(IllegalStateException("Android speech output stopped unexpectedly.")))
							}
						}
					}

					override fun onError(
						utteranceId: String?,
						errorCode: Int,
					) {
						main.post {
							val prefix = activeBatchPrefix
							if (prefix != null && utteranceId?.startsWith(prefix) == true) {
								complete(Result.failure(IllegalStateException("Android speech output failed ($errorCode).")))
							}
						}
					}
				},
			)
		}

	private fun complete(result: Result<Unit>) {
		val callback = activeCompletion ?: return
		activeCompletion = null
		activeBatchPrefix = null
		activeFinalUtterance = null
		callback(result)
	}
}

internal fun selectOfflineVoice(
	voices: Collection<Voice>,
	preferredLocale: Locale,
): Voice? =
	voices
		.asSequence()
		.filterNot(Voice::isNetworkConnectionRequired)
		.maxWithOrNull(
			compareBy<Voice>(
				{ localeScore(it.locale, preferredLocale) },
				Voice::getQuality,
				{ -it.latency },
				Voice::getName,
			),
		)

private fun localeScore(
	voice: Locale,
	preferred: Locale,
): Int =
	when {
		voice == preferred -> 3
		voice.language == preferred.language && voice.country == preferred.country -> 2
		voice.language == preferred.language -> 1
		else -> 0
	}

internal fun splitSpeechText(
	text: String,
	maxLength: Int,
): List<String> {
	require(maxLength > 0)
	val normalized = text.replace(Regex("\\s+"), " ").trim()
	if (normalized.isEmpty()) return emptyList()
	val chunks = mutableListOf<String>()
	var remaining = normalized
	while (remaining.isNotEmpty()) {
		if (remaining.length <= maxLength) {
			chunks += remaining
			break
		}
		val window = remaining.take(maxLength + 1)
		val splitAt =
			listOf(window.lastIndexOf(". "), window.lastIndexOf("? "), window.lastIndexOf("! "), window.lastIndexOf(' '))
				.filter { it > 0 && it <= maxLength }
				.maxOrNull()
				?: maxLength
		val end = if (window.getOrNull(splitAt) in listOf('.', '?', '!')) splitAt + 1 else splitAt
		chunks += remaining.take(end).trim()
		remaining = remaining.drop(end).trim()
	}
	return chunks.filter(String::isNotEmpty)
}
