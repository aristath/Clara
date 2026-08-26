package clara.app.ui.assistant

import android.content.Intent
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.speech.RecognitionListener
import android.speech.RecognitionService
import android.speech.SpeechRecognizer

/**
 * Assistant-role recognition endpoint backed exclusively by Android's on-device recognizer.
 *
 * The voice-interaction contract requires a real [RecognitionService]. This bridge deliberately
 * avoids the device's configurable default recognizer so selecting Clara cannot recurse back into
 * this service, and so assistant dictation never acquires a network speech dependency.
 */
class ClaraRecognitionService : RecognitionService() {
	private val main = Handler(Looper.getMainLooper())
	private var active: RecognitionSession? = null

	override fun onStartListening(recognizerIntent: Intent, callback: Callback) {
		main.post {
			closeActive(cancel = true)
			if (!SpeechRecognizer.isOnDeviceRecognitionAvailable(this)) {
				callback.deliver { error(SpeechRecognizer.ERROR_LANGUAGE_UNAVAILABLE) }
				return@post
			}
			val recognizer =
				runCatching { SpeechRecognizer.createOnDeviceSpeechRecognizer(this) }
					.getOrElse {
						callback.deliver { error(SpeechRecognizer.ERROR_CLIENT) }
						return@post
					}
			val session = RecognitionSession(callback, recognizer)
			active = session
			recognizer.setRecognitionListener(session)
			runCatching { recognizer.startListening(recognizerIntent) }
				.onFailure {
					if (active === session) active = null
					session.finishWithError(SpeechRecognizer.ERROR_CLIENT)
				}
		}
	}

	override fun onStopListening(callback: Callback) {
		main.post { active?.takeIf { it.callback === callback }?.recognizer?.stopListening() }
	}

	override fun onCancel(callback: Callback) {
		main.post {
			active?.takeIf { it.callback === callback }?.let { session ->
				active = null
				session.close(cancel = true)
			}
		}
	}

	override fun onDestroy() {
		closeActive(cancel = true)
		super.onDestroy()
	}

	private fun closeActive(cancel: Boolean) {
		active?.close(cancel)
		active = null
	}

	private inner class RecognitionSession(
		val callback: Callback,
		val recognizer: SpeechRecognizer,
	) : RecognitionListener {
		private var finished = false

		override fun onReadyForSpeech(params: Bundle) = callback.deliver { readyForSpeech(params) }

		override fun onBeginningOfSpeech() = callback.deliver { beginningOfSpeech() }

		override fun onRmsChanged(rmsdB: Float) = callback.deliver { rmsChanged(rmsdB) }

		override fun onBufferReceived(buffer: ByteArray) = callback.deliver { bufferReceived(buffer) }

		override fun onEndOfSpeech() = callback.deliver { endOfSpeech() }

		override fun onError(error: Int) = finish { this.error(error) }

		override fun onResults(results: Bundle) = finish { this.results(results) }

		override fun onPartialResults(partialResults: Bundle) = callback.deliver { partialResults(partialResults) }

		override fun onSegmentResults(segmentResults: Bundle) = callback.deliver { segmentResults(segmentResults) }

		override fun onEndOfSegmentedSession() = finish { endOfSegmentedSession() }

		override fun onLanguageDetection(results: Bundle) = callback.deliver { languageDetection(results) }

		override fun onEvent(eventType: Int, params: Bundle) = Unit

		fun finishWithError(error: Int) = finish { this.error(error) }

		fun close(cancel: Boolean) {
			if (finished) return
			finished = true
			if (cancel) runCatching { recognizer.cancel() }
			recognizer.destroy()
		}

		private fun finish(delivery: Callback.() -> Unit) {
			if (finished) return
			finished = true
			if (active === this) active = null
			callback.deliver(delivery)
			recognizer.destroy()
		}
	}
}

private inline fun RecognitionService.Callback.deliver(block: RecognitionService.Callback.() -> Unit) {
	runCatching(block)
}
