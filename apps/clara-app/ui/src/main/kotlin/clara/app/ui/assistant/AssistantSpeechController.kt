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
	private val onText: (String) -> Unit,
	private val onListening: (Boolean) -> Unit,
	private val onError: (String?) -> Unit,
) : RecognitionListener {
	private var recognizer: SpeechRecognizer? = null
	private var prefix = ""
	private var listening = false

	fun toggle(currentText: String) {
		if (listening) {
			recognizer?.stopListening()
			return
		}
		if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
			onError("Microphone access is off. Enable it in Settings → Phone.")
			return
		}
		if (!SpeechRecognizer.isOnDeviceRecognitionAvailable(context)) {
			onError("On-device speech recognition is unavailable. Type your request instead.")
			return
		}
		if (recognizer == null) {
			recognizer = SpeechRecognizer.createOnDeviceSpeechRecognizer(context).also { it.setRecognitionListener(this) }
		}
		prefix = currentText.trim()
		onError(null)
		listening = true
		onListening(true)
		recognizer?.startListening(
			Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
				putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
				putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
				putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, true)
			},
		)
	}

	fun destroy() {
		recognizer?.cancel()
		recognizer?.destroy()
		recognizer = null
		setListening(false)
	}

	override fun onReadyForSpeech(params: Bundle?) = Unit
	override fun onBeginningOfSpeech() = Unit
	override fun onRmsChanged(rmsdB: Float) = Unit
	override fun onBufferReceived(buffer: ByteArray?) = Unit
	override fun onEndOfSpeech() = Unit

	override fun onError(error: Int) {
		setListening(false)
		onError(speechErrorMessage(error))
	}

	override fun onResults(results: Bundle?) {
		applyRecognition(results)
		setListening(false)
	}

	override fun onPartialResults(partialResults: Bundle?) {
		applyRecognition(partialResults)
	}

	override fun onEvent(eventType: Int, params: Bundle?) = Unit

	private fun applyRecognition(results: Bundle?) {
		recognizedText(prefix, results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION).orEmpty())?.let(onText)
	}

	private fun setListening(value: Boolean) {
		listening = value
		onListening(value)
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
		SpeechRecognizer.ERROR_NO_MATCH, SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> "I didn’t catch that. Try again or type your request."
		SpeechRecognizer.ERROR_RECOGNIZER_BUSY -> "Voice input is busy. Try again in a moment."
		else -> "Voice input stopped. Try again or type your request."
	}
