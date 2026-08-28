package clara.app.ui.voice

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.media.MediaRecorder
import android.net.Uri
import android.os.IBinder
import android.os.SystemClock
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import clara.app.system.notifications.withClaraAppearance
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

sealed interface VoiceNoteState {
	data class Idle(val notice: String? = null) : VoiceNoteState

	data class Recording(
		val noteId: String,
		val elapsedMs: Long,
		val paused: Boolean,
		val amplitude: Float,
	) : VoiceNoteState

	data class Ready(
		val note: VoiceNote,
		val notice: String? = null,
	) : VoiceNoteState

	data class Failed(
		val message: String,
		val retainedId: String? = null,
	) : VoiceNoteState
}

interface VoiceNoteRecorder {
	val state: StateFlow<VoiceNoteState>

	fun restore()

	fun start()

	fun pause()

	fun resume()

	fun finish()

	fun discard()

	fun contentUri(note: VoiceNote): Uri
}

class AndroidVoiceNoteRecorder internal constructor(
	context: Context,
	private val discardStored: (String?) -> Boolean,
) : VoiceNoteRecorder {
	constructor(context: Context) : this(context, VoiceNoteCaptureStore(context.applicationContext)::discard)

	private val appContext = context.applicationContext

	override val state: StateFlow<VoiceNoteState> = VoiceNoteRecordingService.state

	override fun restore() = VoiceNoteRecordingService.restore(appContext)

	override fun start() {
		if (state.value is VoiceNoteState.Ready || state.value is VoiceNoteState.Recording) return
		command(VoiceNoteRecordingService.ACTION_START, foreground = true)
	}

	override fun pause() {
		if (state.value is VoiceNoteState.Recording) command(VoiceNoteRecordingService.ACTION_PAUSE)
	}

	override fun resume() {
		if (state.value is VoiceNoteState.Recording) command(VoiceNoteRecordingService.ACTION_RESUME)
	}

	override fun finish() {
		if (state.value is VoiceNoteState.Recording) command(VoiceNoteRecordingService.ACTION_FINISH)
	}

	override fun discard() {
		when (val current = state.value) {
			is VoiceNoteState.Recording -> command(VoiceNoteRecordingService.ACTION_DISCARD)
			is VoiceNoteState.Ready -> {
				if (runCatching { discardStored(current.note.id) }.getOrDefault(false)) VoiceNoteRecordingService.resetState()
				else VoiceNoteRecordingService.reportDiscardFailure(current.note.id)
			}
			is VoiceNoteState.Failed -> {
				val id = current.retainedId
				if (id == null || runCatching { discardStored(id) }.getOrDefault(false)) VoiceNoteRecordingService.resetState()
				else VoiceNoteRecordingService.reportDiscardFailure(id)
			}
			is VoiceNoteState.Idle -> VoiceNoteRecordingService.resetState()
		}
	}

	override fun contentUri(note: VoiceNote): Uri = VoiceNoteCaptureStore(appContext).contentUri(appContext, note)

	private fun command(
		action: String,
		foreground: Boolean = false,
	) {
		val intent = Intent(appContext, VoiceNoteRecordingService::class.java).setAction(action)
		runCatching {
			if (foreground) ContextCompat.startForegroundService(appContext, intent)
			else appContext.startService(intent)
		}.onFailure { VoiceNoteRecordingService.reportCommandFailure(it) }
	}
}

/** Visible, user-started microphone capture that remains controllable when Clara is backgrounded. */
class VoiceNoteRecordingService : Service(), MediaRecorder.OnInfoListener, MediaRecorder.OnErrorListener {
	private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
	private val store by lazy { VoiceNoteCaptureStore(this) }
	private val audioManager by lazy { getSystemService(AudioManager::class.java) }
	private var recorder: MediaRecorder? = null
	private var target: VoiceNoteTarget? = null
	private var timer: Job? = null
	private var accumulatedMs = 0L
	private var resumedAt = 0L
	private var stopping = false
	private var lastNotificationSecond = -1L
	private var focusRequest: AudioFocusRequest? = null

	override fun onBind(intent: Intent?): IBinder? = null

	override fun onCreate() {
		super.onCreate()
		createChannel()
		restore(this)
	}

	override fun onStartCommand(
		intent: Intent?,
		flags: Int,
		startId: Int,
	): Int {
		when (intent?.action) {
			ACTION_START -> startCapture()
			ACTION_PAUSE -> pauseCapture()
			ACTION_RESUME -> resumeCapture()
			ACTION_FINISH -> finishCapture()
			ACTION_DISCARD -> discardCapture()
			else -> stopSelf(startId)
		}
		return START_NOT_STICKY
	}

	private fun startCapture() {
		if (recorder != null || mutableState.value is VoiceNoteState.Ready) return
		if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
			fail("Microphone access is off. Enable it in Clara’s app settings.")
			return
		}
		ServiceCompat.startForeground(
			this,
			NOTIFICATION_ID,
			notification("Preparing voice note…", paused = false),
			ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE,
		)
		try {
			val focus =
				AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_EXCLUSIVE)
					.setAudioAttributes(
						AudioAttributes.Builder()
							.setUsage(AudioAttributes.USAGE_ASSISTANCE_ACCESSIBILITY)
							.setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
							.build(),
					)
					.setOnAudioFocusChangeListener { change ->
						if (
							change == AudioManager.AUDIOFOCUS_LOSS ||
							change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT ||
							change == AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK
						) {
							pauseCapture()
						}
					}
					.build()
			if (audioManager.requestAudioFocus(focus) != AudioManager.AUDIOFOCUS_REQUEST_GRANTED) {
				error("Another app is using the microphone")
			}
			focusRequest = focus
			val prepared = store.prepare()
			val mediaRecorder =
				MediaRecorder(this).apply {
					setAudioSource(MediaRecorder.AudioSource.MIC)
					setPrivacySensitive(true)
					setOutputFormat(MediaRecorder.OutputFormat.MPEG_4)
					setAudioEncoder(MediaRecorder.AudioEncoder.AAC)
					setAudioChannels(1)
					setAudioSamplingRate(48_000)
					setAudioEncodingBitRate(96_000)
					setMaxDuration(VoiceNoteCaptureStore.MAX_DURATION_MS.toInt())
					setMaxFileSize(VoiceNoteCaptureStore.MAX_FILE_BYTES)
					setOutputFile(prepared.partialFile.absolutePath)
					setOnInfoListener(this@VoiceNoteRecordingService)
					setOnErrorListener(this@VoiceNoteRecordingService)
					prepare()
					start()
				}
			target = prepared
			recorder = mediaRecorder
			accumulatedMs = 0L
			resumedAt = SystemClock.elapsedRealtime()
			mutableState.value = VoiceNoteState.Recording(prepared.id, 0L, paused = false, amplitude = 0f)
			startTimer()
			updateNotification()
		} catch (error: Throwable) {
			releaseRecorder()
			val id = target?.id
			val discarded = runCatching { store.discard(id) }.getOrDefault(false)
			target = null
			fail(if (discarded) error.message ?: "The microphone could not start" else DISCARD_FAILURE, if (discarded) null else id)
		}
	}

	private fun pauseCapture() {
		val current = mutableState.value as? VoiceNoteState.Recording ?: return
		if (current.paused) return
		try {
			recorder?.pause() ?: return
			accumulatedMs = elapsedNow()
			resumedAt = 0L
			mutableState.value = current.copy(elapsedMs = accumulatedMs, paused = true, amplitude = 0f)
			updateNotification()
		} catch (error: Throwable) {
			failCapture(error.message ?: "The recording could not be paused")
		}
	}

	private fun resumeCapture() {
		val current = mutableState.value as? VoiceNoteState.Recording ?: return
		if (!current.paused) return
		try {
			recorder?.resume() ?: return
			resumedAt = SystemClock.elapsedRealtime()
			mutableState.value = current.copy(paused = false, amplitude = 0f)
			updateNotification()
		} catch (error: Throwable) {
			failCapture(error.message ?: "The recording could not resume")
		}
	}

	private fun finishCapture(limitReached: Boolean = false) {
		val currentTarget = target ?: return
		val duration = elapsedNow().coerceAtMost(VoiceNoteCaptureStore.MAX_DURATION_MS)
		stopping = true
		try {
			recorder?.stop()
			releaseRecorder()
			val note = store.finish(currentTarget, duration)
			target = null
			mutableState.value =
				VoiceNoteState.Ready(
					note,
					notice = if (limitReached) "Recording stopped at the 30-minute limit." else null,
				)
			stopForeground(STOP_FOREGROUND_REMOVE)
			stopSelf()
		} catch (_: Throwable) {
			releaseRecorder()
			val discarded = runCatching { store.discard(currentTarget.id) }.getOrDefault(false)
			target = null
			fail(
				if (discarded) "The recording was too short or could not be saved. Try again." else DISCARD_FAILURE,
				if (discarded) null else currentTarget.id,
			)
		} finally {
			stopping = false
		}
	}

	private fun discardCapture() {
		stopping = true
		releaseRecorder()
		val id = target?.id ?: (mutableState.value as? VoiceNoteState.Ready)?.note?.id
		val discarded = runCatching { store.discard(id) }.getOrDefault(false)
		target = null
		mutableState.value = if (discarded) VoiceNoteState.Idle() else VoiceNoteState.Failed(DISCARD_FAILURE, id)
		stopForeground(STOP_FOREGROUND_REMOVE)
		stopSelf()
		stopping = false
	}

	private fun failCapture(message: String) {
		stopping = true
		releaseRecorder()
		val id = target?.id
		val discarded = runCatching { store.discard(id) }.getOrDefault(false)
		target = null
		fail(if (discarded) message else DISCARD_FAILURE, if (discarded) null else id)
		stopping = false
	}

	private fun fail(
		message: String,
		retainedId: String? = null,
	) {
		mutableState.value = VoiceNoteState.Failed(message, retainedId)
		stopForeground(STOP_FOREGROUND_REMOVE)
		stopSelf()
	}

	private fun elapsedNow(): Long =
		(accumulatedMs + if (resumedAt > 0L) SystemClock.elapsedRealtime() - resumedAt else 0L)
			.coerceIn(0L, VoiceNoteCaptureStore.MAX_DURATION_MS)

	private fun startTimer() {
		timer?.cancel()
		timer =
			scope.launch {
				while (isActive) {
					delay(100)
					val current = mutableState.value as? VoiceNoteState.Recording ?: break
					val amplitude =
						if (current.paused) 0f
						else runCatching { (recorder?.maxAmplitude ?: 0) / 32_767f }.getOrDefault(0f).coerceIn(0f, 1f)
					mutableState.value = current.copy(elapsedMs = elapsedNow(), amplitude = amplitude)
					val second = mutableState.value.let { (it as VoiceNoteState.Recording).elapsedMs / 1_000L }
					if (second != lastNotificationSecond) {
						lastNotificationSecond = second
						updateNotification()
					}
				}
			}
	}

	private fun releaseRecorder() {
		timer?.cancel()
		timer = null
		runCatching { recorder?.reset() }
		runCatching { recorder?.release() }
		recorder = null
		focusRequest?.let { runCatching { audioManager.abandonAudioFocusRequest(it) } }
		focusRequest = null
		resumedAt = 0L
	}

	override fun onInfo(
		mr: MediaRecorder?,
		what: Int,
		extra: Int,
	) {
		if (what == MediaRecorder.MEDIA_RECORDER_INFO_MAX_DURATION_REACHED || what == MediaRecorder.MEDIA_RECORDER_INFO_MAX_FILESIZE_REACHED) {
			finishCapture(limitReached = true)
		}
	}

	override fun onError(
		mr: MediaRecorder?,
		what: Int,
		extra: Int,
	) = failCapture("The microphone stopped unexpectedly. Try recording again.")

	override fun onDestroy() {
		if (recorder != null && !stopping) {
			releaseRecorder()
			val id = target?.id
			val discarded = runCatching { store.discard(id) }.getOrDefault(false)
			target = null
			mutableState.value =
				VoiceNoteState.Failed(
					if (discarded) "Recording was interrupted before it could be saved." else DISCARD_FAILURE,
					if (discarded) null else id,
				)
		}
		scope.cancel()
		super.onDestroy()
	}

	private fun createChannel() {
		val manager = getSystemService(NotificationManager::class.java)
		if (manager.getNotificationChannel(CHANNEL_ID) != null) return
		manager.createNotificationChannel(
			NotificationChannel(CHANNEL_ID, "Voice notes", NotificationManager.IMPORTANCE_LOW).apply {
				description = "Visible controls while Clara records a voice note"
				setShowBadge(false)
			},
		)
	}

	private fun updateNotification() {
		val current = mutableState.value as? VoiceNoteState.Recording ?: return
		getSystemService(NotificationManager::class.java).notify(
			NOTIFICATION_ID,
			notification(
				if (current.paused) "Voice note paused · ${formatDuration(current.elapsedMs)}" else "Recording · ${formatDuration(current.elapsedMs)}",
				current.paused,
			),
		)
	}

	private fun notification(
		text: String,
		paused: Boolean,
	): Notification {
		val launch = packageManager.getLaunchIntentForPackage(packageName)
		return NotificationCompat.Builder(this, CHANNEL_ID)
			.withClaraAppearance(this)
			.setSmallIcon(clara.app.system.R.drawable.ic_stat_clara)
			.setContentTitle("Clara voice note")
			.setContentText(text)
			.setOnlyAlertOnce(true)
			.setOngoing(true)
			.setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
			.setCategory(NotificationCompat.CATEGORY_SERVICE)
			.apply {
				if (launch != null) {
					setContentIntent(
						PendingIntent.getActivity(
							this@VoiceNoteRecordingService,
							10,
							launch,
							PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
						),
					)
				}
			}
			.addAction(
				if (paused) android.R.drawable.ic_media_play else android.R.drawable.ic_media_pause,
				if (paused) "Resume" else "Pause",
				serviceAction(if (paused) ACTION_RESUME else ACTION_PAUSE, if (paused) 12 else 11),
			)
			.addAction(android.R.drawable.checkbox_on_background, "Finish", serviceAction(ACTION_FINISH, 13))
			.addAction(android.R.drawable.ic_menu_delete, "Discard", serviceAction(ACTION_DISCARD, 14))
			.build()
	}

	private fun serviceAction(
		action: String,
		requestCode: Int,
	): PendingIntent =
		PendingIntent.getService(
			this,
			requestCode,
			Intent(this, VoiceNoteRecordingService::class.java).setAction(action),
			PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
		)

	companion object {
		internal const val ACTION_START = "clara.app.voice.START"
		internal const val ACTION_PAUSE = "clara.app.voice.PAUSE"
		internal const val ACTION_RESUME = "clara.app.voice.RESUME"
		internal const val ACTION_FINISH = "clara.app.voice.FINISH"
		internal const val ACTION_DISCARD = "clara.app.voice.DISCARD"
		private const val CHANNEL_ID = "clara_voice_notes"
		private const val NOTIFICATION_ID = 6
		private val mutableState = MutableStateFlow<VoiceNoteState>(VoiceNoteState.Idle())
		val state: StateFlow<VoiceNoteState> = mutableState.asStateFlow()

		internal fun restore(context: Context) {
			val current = mutableState.value
			if (current !is VoiceNoteState.Idle || current.notice != null) return
			val restored = VoiceNoteCaptureStore(context.applicationContext).restore()
			mutableState.value =
				when {
					restored.cleanupFailedId != null -> VoiceNoteState.Failed(DISCARD_FAILURE, restored.cleanupFailedId)
					restored.note != null -> VoiceNoteState.Ready(restored.note)
					restored.interruptedRecordingDiscarded -> VoiceNoteState.Idle("An interrupted recording was discarded.")
					else -> VoiceNoteState.Idle()
				}
		}

		internal fun reportCommandFailure(error: Throwable) {
			mutableState.value = VoiceNoteState.Failed(error.message ?: "Voice-note controls are unavailable")
		}

		internal fun reportDiscardFailure(id: String?) {
			mutableState.value = VoiceNoteState.Failed(DISCARD_FAILURE, id)
		}

		internal fun resetState() {
			mutableState.value = VoiceNoteState.Idle()
		}

		internal fun formatDuration(durationMs: Long): String {
			val totalSeconds = (durationMs.coerceAtLeast(0L) / 1_000L)
			return "%d:%02d".format(totalSeconds / 60L, totalSeconds % 60L)
		}

		private const val DISCARD_FAILURE = "The voice note could not be deleted. Free storage and try Discard again."
	}
}
