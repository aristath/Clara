package clara.app.ui.assistant

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Bundle
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import androidx.core.content.ContextCompat

internal class AssistantSpeechController(
	private val context: Context,
) : AssistantVoiceInput {
	private var active: RecognitionSession? = null

	override fun start(
		prefix: String,
		onPartial: (String) -> Unit,
		onFinal: (String) -> Unit,
		onError: (String) -> Unit,
	): Result<Unit> =
			runCatching {
				if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
					error("Microphone access is off. Enable it in Settings → Phone.")
				}
				if (!SpeechRecognizer.isOnDeviceRecognitionAvailable(context)) error(speechUnavailableMessage())
				cancel()
				val recognizer = SpeechRecognizer.createOnDeviceSpeechRecognizer(context)
				val session = RecognitionSession(recognizer, prefix.trim(), onPartial, onFinal, onError)
				active = session
				recognizer.setRecognitionListener(session)
				recognizer.startListening(
					Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
					putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
					putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
					putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, true)
				},
				)
			}

	override fun finish() {
		active?.recognizer?.stopListening()
	}

	override fun cancel() {
		val session = active
		active = null
		session?.close(cancel = true)
	}

	override fun destroy() {
		cancel()
	}

	private inner class RecognitionSession(
		val recognizer: SpeechRecognizer,
		private val prefix: String,
		private val onPartial: (String) -> Unit,
		private val onFinal: (String) -> Unit,
		private val onFailure: (String) -> Unit,
	) : RecognitionListener {
		private var closed = false

		override fun onReadyForSpeech(params: Bundle?) = Unit
		override fun onBeginningOfSpeech() = Unit
		override fun onRmsChanged(rmsdB: Float) = Unit
		override fun onBufferReceived(buffer: ByteArray?) = Unit
		override fun onEndOfSpeech() = Unit

		override fun onError(error: Int) = finish { onFailure(speechErrorMessage(error)) }

		override fun onResults(results: Bundle?) =
			finish {
				val recognized = recognizedText(prefix, results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION).orEmpty())
				if (recognized == null) onFailure(speechErrorMessage(SpeechRecognizer.ERROR_NO_MATCH)) else onFinal(recognized)
			}

		override fun onPartialResults(partialResults: Bundle?) {
			if (active !== this || closed) return
			recognizedText(prefix, partialResults?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION).orEmpty())?.let(onPartial)
		}

		override fun onEvent(eventType: Int, params: Bundle?) = Unit

		fun close(cancel: Boolean) {
			if (closed) return
			closed = true
			if (cancel) runCatching { recognizer.cancel() }
			recognizer.destroy()
		}

		private fun finish(callback: () -> Unit) {
			if (active !== this || closed) return
			active = null
			closed = true
			recognizer.destroy()
			callback()
		}
	}
}

internal fun recognizedText(
	prefix: String,
	results: List<String>,
): String? {
	val recognized = results.firstOrNull()?.trim().orEmpty()
	if (recognized.isEmpty()) return null
	return listOf(prefix.trim(), recognized).filter(String::isNotBlank).joinToString(" ")
}

internal fun speechErrorMessage(error: Int): String =
	when (error) {
		SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> "Microphone access is off. Enable it in Settings → Phone."
		SpeechRecognizer.ERROR_NO_MATCH, SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> "I didn’t catch that. Tap the microphone to try again."
		SpeechRecognizer.ERROR_RECOGNIZER_BUSY -> "Voice input is busy. Tap the microphone again in a moment."
		SpeechRecognizer.ERROR_LANGUAGE_NOT_SUPPORTED,
		SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE,
		-> "The on-device speech model for this language is unavailable. Install it in Android voice settings or use text."
		else -> "Voice input stopped. Tap the microphone to try again or use text."
	}
