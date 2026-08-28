package clara.app.ui.meeting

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
import kotlinx.coroutines.withContext

sealed interface MeetingRecordingState {
	data class Idle(val notice: String? = null) : MeetingRecordingState

	data class Recording(
		val meetingId: String,
		val title: String,
		val elapsedMs: Long,
		val paused: Boolean,
		val amplitude: Float,
		val savedThroughMs: Long,
	) : MeetingRecordingState

	data class Finalizing(
		val meetingId: String,
		val title: String,
		val durationMs: Long,
	) : MeetingRecordingState

	data class Ready(
		val recording: MeetingRecording,
		val notice: String? = null,
	) : MeetingRecordingState

	data class Failed(
		val meetingId: String?,
		val message: String,
		val recoverable: Boolean,
	) : MeetingRecordingState
}

interface MeetingRecorder {
	val state: StateFlow<MeetingRecordingState>

	fun restore()

	/** Returns true only when Android accepted the foreground recording command. */
	fun start(title: String): Boolean

	fun pause()

	fun resume()

	fun finish()

	fun retryFinalization()

	fun rename(recording: MeetingRecording, title: String): MeetingRecording

	fun discard()

	fun contentUri(recording: MeetingRecording): Uri
}

class AndroidMeetingRecorder internal constructor(
	context: Context,
	private val discardStored: (String?) -> Boolean,
) : MeetingRecorder {
	constructor(context: Context) : this(context, MeetingRecordingStore(context.applicationContext)::discard)

	private val appContext = context.applicationContext
	override val state: StateFlow<MeetingRecordingState> = MeetingRecordingService.state

	override fun restore() = MeetingRecordingService.restore(appContext)

	override fun start(title: String): Boolean {
		if (state.value !is MeetingRecordingState.Idle) return false
		return command(MeetingRecordingService.ACTION_START, foreground = true) {
			putExtra(MeetingRecordingService.EXTRA_TITLE, title)
		}
	}

	override fun pause() {
		if (state.value is MeetingRecordingState.Recording) command(MeetingRecordingService.ACTION_PAUSE)
	}

	override fun resume() {
		if (state.value is MeetingRecordingState.Recording) command(MeetingRecordingService.ACTION_RESUME)
	}

	override fun finish() {
		if (state.value is MeetingRecordingState.Recording) command(MeetingRecordingService.ACTION_FINISH)
	}

	override fun retryFinalization() {
		if ((state.value as? MeetingRecordingState.Failed)?.recoverable == true) {
			command(MeetingRecordingService.ACTION_RECOVER, foreground = true)
		}
	}

	override fun rename(recording: MeetingRecording, title: String): MeetingRecording =
		MeetingRecordingStore(appContext).rename(recording, title).also(MeetingRecordingService::replaceReadyRecording)

	override fun discard() {
		when (val current = state.value) {
			is MeetingRecordingState.Recording, is MeetingRecordingState.Finalizing -> command(MeetingRecordingService.ACTION_DISCARD)
			is MeetingRecordingState.Ready -> {
				if (runCatching { discardStored(current.recording.id) }.getOrDefault(false)) MeetingRecordingService.resetState()
				else MeetingRecordingService.reportDiscardFailure(current.recording.id)
			}
			is MeetingRecordingState.Failed -> {
				val id = current.meetingId
				if (id == null || runCatching { discardStored(id) }.getOrDefault(false)) MeetingRecordingService.resetState()
				else MeetingRecordingService.reportDiscardFailure(id)
			}
			is MeetingRecordingState.Idle -> MeetingRecordingService.resetState()
		}
	}

	override fun contentUri(recording: MeetingRecording): Uri = MeetingRecordingStore(appContext).contentUri(appContext, recording)

	private fun command(
		action: String,
		foreground: Boolean = false,
		configure: Intent.() -> Unit = {},
	): Boolean {
		val intent = Intent(appContext, MeetingRecordingService::class.java).setAction(action).apply(configure)
		return runCatching {
			if (foreground) ContextCompat.startForegroundService(appContext, intent) else appContext.startService(intent)
		}.fold(
			onSuccess = { true },
			onFailure = {
				MeetingRecordingService.reportCommandFailure(it)
				false
			},
		)
	}
}

/** Foreground, microphone-only capture for explicitly started meetings. */
class MeetingRecordingService : Service(), MediaRecorder.OnInfoListener, MediaRecorder.OnErrorListener {
	private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
	private val store by lazy { MeetingRecordingStore(this) }
	private var recorder: MediaRecorder? = null
	private var target: MeetingRecordingTarget? = null
	private var segmentTarget: MeetingSegmentTarget? = null
	private val segments = mutableListOf<MeetingSegment>()
	private var timer: Job? = null
	private var finalization: Job? = null
	private var savedDurationMs = 0L
	private var segmentStartedAt = 0L
	private var generation = 0
	private var shuttingDown = false
	private var lastNotificationSecond = -1L

	override fun onBind(intent: Intent?): IBinder? = null

	override fun onCreate() {
		super.onCreate()
		createChannel()
	}

	override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
		when (intent?.action) {
			ACTION_START -> startCapture(intent.getStringExtra(EXTRA_TITLE).orEmpty())
			ACTION_PAUSE -> pauseCapture()
			ACTION_RESUME -> resumeCapture()
			ACTION_FINISH -> finishCapture()
			ACTION_RECOVER -> recoverCapture()
			ACTION_DISCARD -> discardCapture()
			else -> stopSelf(startId)
		}
		return START_NOT_STICKY
	}

	private fun startCapture(rawTitle: String) {
		if (recorder != null || target != null || mutableState.value !is MeetingRecordingState.Idle) return
		if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
			fail(null, "Microphone access is off. Enable it in Clara’s app settings.", recoverable = false)
			return
		}
		ServiceCompat.startForeground(
			this,
			NOTIFICATION_ID,
			notification("Preparing meeting recording…"),
			ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE,
		)
		try {
			val prepared = store.prepare(rawTitle)
			target = prepared
			segments.clear()
			savedDurationMs = 0L
			generation += 1
			startSegment()
			mutableState.value = recordingState(paused = false)
			startTimer()
			updateNotification()
		} catch (error: Throwable) {
			releaseRecorder()
			val id = target?.id
			val discarded = runCatching { store.discard(id) }.getOrDefault(false)
			target = null
			fail(
				id,
				if (discarded) error.message ?: "The microphone could not start" else DISCARD_FAILURE,
				recoverable = false,
			)
		}
	}

	private fun startSegment() {
		val meeting = checkNotNull(target)
		val remainingDuration = MeetingRecordingStore.MAX_DURATION_MS - savedDurationMs
		val remainingBytes = MeetingRecordingStore.MAX_FILE_BYTES - segments.sumOf(MeetingSegment::sizeBytes)
		check(remainingDuration >= MeetingRecordingStore.MIN_SEGMENT_MS && remainingBytes > 0L) { "Meeting recording limit reached" }
		val prepared = store.prepareSegment(meeting)
		try {
			val mediaRecorder =
				MediaRecorder(this).apply {
					setAudioSource(MediaRecorder.AudioSource.MIC)
					setPrivacySensitive(true)
					setOutputFormat(MediaRecorder.OutputFormat.MPEG_4)
					setAudioEncoder(MediaRecorder.AudioEncoder.AAC)
					setAudioChannels(1)
					setAudioSamplingRate(48_000)
					setAudioEncodingBitRate(64_000)
					setMaxDuration(minOf(MeetingRecordingStore.SEGMENT_DURATION_MS, remainingDuration).toInt())
					setMaxFileSize(remainingBytes)
					setOutputFile(prepared.partialFile.absolutePath)
					setOnInfoListener(this@MeetingRecordingService)
					setOnErrorListener(this@MeetingRecordingService)
					prepare()
					start()
				}
			segmentTarget = prepared
			recorder = mediaRecorder
			segmentStartedAt = SystemClock.elapsedRealtime()
		} catch (error: Throwable) {
			store.discardPartial(prepared)
			throw error
		}
	}

	private fun pauseCapture() {
		val current = mutableState.value as? MeetingRecordingState.Recording ?: return
		if (current.paused || activeSegmentDuration() < MeetingRecordingStore.MIN_SEGMENT_MS) return
		try {
			commitSegment()
			mutableState.value = recordingState(paused = true)
			updateNotification()
		} catch (error: Throwable) {
			failActive(error.message ?: "The meeting recording could not be paused")
		}
	}

	private fun resumeCapture() {
		val current = mutableState.value as? MeetingRecordingState.Recording ?: return
		if (!current.paused) return
		try {
			startSegment()
			mutableState.value = recordingState(paused = false)
			updateNotification()
		} catch (error: Throwable) {
			failActive(error.message ?: "The meeting recording could not resume")
		}
	}

	private fun checkpoint() {
		if (recorder == null || target == null) return
		try {
			commitSegment()
			if (savedDurationMs >= MeetingRecordingStore.MAX_DURATION_MS || segments.sumOf(MeetingSegment::sizeBytes) >= MeetingRecordingStore.MAX_FILE_BYTES) {
				finishCapture(limitReached = true)
			} else {
				startSegment()
				mutableState.value = recordingState(paused = false)
				updateNotification()
			}
		} catch (error: Throwable) {
			failActive(error.message ?: "The meeting checkpoint could not be saved")
		}
	}

	private fun commitSegment() {
		val currentTarget = checkNotNull(segmentTarget)
		val duration = activeSegmentDuration()
		val media = checkNotNull(recorder)
		try {
			media.stop()
		} finally {
			releaseRecorder()
		}
		if (duration < MeetingRecordingStore.MIN_SEGMENT_MS) {
			store.discardPartial(currentTarget)
			error("The recording segment was too short")
		}
		val completed = store.finishSegment(currentTarget, duration)
		segmentTarget = null
		segments += completed
		savedDurationMs += completed.durationMs
	}

	private fun finishCapture(limitReached: Boolean = false) {
		val meeting = target ?: return
		val elapsed = elapsedNow()
		if (elapsed < MeetingRecordingStore.MIN_DURATION_MS) return
		try {
			if (recorder != null) commitSegment()
			val recoverable = store.beginFinalization(meeting)
			mutableState.value = MeetingRecordingState.Finalizing(meeting.id, meeting.title, recoverable.durationMs)
			updateNotification()
			finalizeMeeting(recoverable, limitReached)
		} catch (error: Throwable) {
			failActive(error.message ?: "The meeting recording could not be finalized")
		}
	}

	private fun recoverCapture() {
		if (recorder != null || finalization?.isActive == true) return
		ServiceCompat.startForeground(
			this,
			NOTIFICATION_ID,
			notification("Recovering meeting recording…"),
			ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE,
		)
		val restored = store.restore()
		val recoverable = restored.recoverable
		if (recoverable == null) {
			if (restored.recording != null) {
				mutableState.value = MeetingRecordingState.Ready(restored.recording)
				stopForeground(STOP_FOREGROUND_REMOVE)
				stopSelf()
			} else {
				fail(null, "No recoverable meeting recording was found.", recoverable = false)
			}
			return
		}
		target = recoverable.target
		segments.clear()
		segments += recoverable.segments
		savedDurationMs = recoverable.durationMs
		generation += 1
		mutableState.value = MeetingRecordingState.Finalizing(recoverable.target.id, recoverable.target.title, recoverable.durationMs)
		updateNotification()
		finalizeMeeting(runCatching { store.beginFinalization(recoverable.target) }.getOrDefault(recoverable), limitReached = false)
	}

	private fun finalizeMeeting(
		recoverable: RecoverableMeeting,
		limitReached: Boolean,
	) {
		val runGeneration = generation
		finalization?.cancel()
		finalization =
			scope.launch {
				try {
					val recording =
						withContext(Dispatchers.IO) {
							val output = store.mergedPartial(recoverable.target)
							MeetingAudioMuxer.merge(recoverable.segments, output)
							if (generation != runGeneration) {
								output.delete()
								return@withContext null
							}
							store.publish(recoverable.target, output)
						}
					if (recording == null || generation != runGeneration) return@launch
					target = null
					segments.clear()
					savedDurationMs = 0L
					mutableState.value =
						MeetingRecordingState.Ready(
							recording,
							if (limitReached) "Recording stopped at the six-hour or 256 MB limit." else null,
						)
					shuttingDown = true
					stopForeground(STOP_FOREGROUND_REMOVE)
					stopSelf()
				} catch (error: Throwable) {
					if (generation == runGeneration) {
						fail(recoverable.target.id, error.message ?: "The meeting recording could not be finalized", recoverable = true)
					}
				}
			}
	}

	private fun discardCapture() {
		generation += 1
		finalization?.cancel()
		finalization = null
		releaseRecorder()
		val id =
			target?.id
				?: (mutableState.value as? MeetingRecordingState.Finalizing)?.meetingId
				?: (mutableState.value as? MeetingRecordingState.Ready)?.recording?.id
				?: (mutableState.value as? MeetingRecordingState.Failed)?.meetingId
		val discarded = runCatching { store.discard(id) }.getOrDefault(false)
		target = null
		segmentTarget = null
		segments.clear()
		savedDurationMs = 0L
		mutableState.value =
			if (discarded) MeetingRecordingState.Idle()
			else MeetingRecordingState.Failed(id, DISCARD_FAILURE, recoverable = false)
		shuttingDown = true
		stopForeground(STOP_FOREGROUND_REMOVE)
		stopSelf()
	}

	private fun failActive(message: String) {
		val meeting = target
		releaseRecorder()
		segmentTarget = null
		val recoverable = recoverMeeting(meeting)
		fail(meeting?.id, message, recoverable != null)
	}

	private fun recoverMeeting(meeting: MeetingRecordingTarget?): RecoverableMeeting? {
		if (meeting == null) return null
		val restored = runCatching { store.restore() }.getOrNull() ?: return null
		val recoverable = restored.recoverable?.takeIf { it.target.id == meeting.id } ?: return null
		return runCatching { store.beginFinalization(recoverable.target) }.getOrNull()
	}

	private fun fail(meetingId: String?, message: String, recoverable: Boolean) {
		mutableState.value = MeetingRecordingState.Failed(meetingId, message, recoverable)
		shuttingDown = true
		stopForeground(STOP_FOREGROUND_REMOVE)
		stopSelf()
	}

	private fun recordingState(paused: Boolean): MeetingRecordingState.Recording {
		val meeting = checkNotNull(target)
		return MeetingRecordingState.Recording(
			meetingId = meeting.id,
			title = meeting.title,
			elapsedMs = elapsedNow(),
			paused = paused,
			amplitude = 0f,
			savedThroughMs = savedDurationMs,
		)
	}

	private fun activeSegmentDuration(): Long =
		if (segmentStartedAt > 0L) (SystemClock.elapsedRealtime() - segmentStartedAt).coerceAtLeast(0L) else 0L

	private fun elapsedNow(): Long =
		(savedDurationMs + if (recorder != null) activeSegmentDuration() else 0L).coerceIn(0L, MeetingRecordingStore.MAX_DURATION_MS)

	private fun startTimer() {
		timer?.cancel()
		timer =
			scope.launch {
				while (isActive) {
					delay(100)
					val current = mutableState.value as? MeetingRecordingState.Recording ?: break
					val amplitude =
						if (current.paused) 0f
						else runCatching { (recorder?.maxAmplitude ?: 0) / 32_767f }.getOrDefault(0f).coerceIn(0f, 1f)
					mutableState.value = current.copy(elapsedMs = elapsedNow(), amplitude = amplitude, savedThroughMs = savedDurationMs)
					val second = elapsedNow() / 1_000L
					if (second != lastNotificationSecond) {
						lastNotificationSecond = second
						updateNotification()
					}
				}
			}
	}

	private fun releaseRecorder() {
		runCatching { recorder?.reset() }
		runCatching { recorder?.release() }
		recorder = null
		segmentStartedAt = 0L
	}

	override fun onInfo(mr: MediaRecorder?, what: Int, extra: Int) {
		when (what) {
			MediaRecorder.MEDIA_RECORDER_INFO_MAX_DURATION_REACHED -> checkpoint()
			MediaRecorder.MEDIA_RECORDER_INFO_MAX_FILESIZE_REACHED -> finishCapture(limitReached = true)
		}
	}

	override fun onError(mr: MediaRecorder?, what: Int, extra: Int) = failActive("The microphone stopped unexpectedly.")

	override fun onDestroy() {
		if (target != null && !shuttingDown) {
			if (recorder != null) {
				runCatching { if (activeSegmentDuration() >= MeetingRecordingStore.MIN_SEGMENT_MS) commitSegment() else releaseRecorder() }
			}
			segmentTarget = null
			val meeting = target
			val recoverable = recoverMeeting(meeting)
			mutableState.value =
				MeetingRecordingState.Failed(
					meeting?.id,
					if (recoverable != null) "Recording was interrupted. Clara saved completed audio for recovery." else "Recording was interrupted before enough audio was saved.",
					recoverable != null,
				)
		}
		timer?.cancel()
		scope.cancel()
		super.onDestroy()
	}

	private fun createChannel() {
		val manager = getSystemService(NotificationManager::class.java)
		if (manager.getNotificationChannel(CHANNEL_ID) != null) return
		manager.createNotificationChannel(
			NotificationChannel(CHANNEL_ID, "Meeting recording", NotificationManager.IMPORTANCE_LOW).apply {
				description = "Visible controls while Clara records a meeting"
				setShowBadge(false)
			},
		)
	}

	private fun updateNotification() {
		val current = mutableState.value
		val text =
			when (current) {
				is MeetingRecordingState.Recording ->
					if (current.paused) "Paused · ${formatDuration(current.elapsedMs)}" else "Recording · ${formatDuration(current.elapsedMs)}"
				is MeetingRecordingState.Finalizing -> "Finalizing · ${formatDuration(current.durationMs)}"
				else -> return
			}
		getSystemService(NotificationManager::class.java).notify(NOTIFICATION_ID, notification(text))
	}

	private fun notification(text: String): Notification {
		val current = mutableState.value
		val launch = packageManager.getLaunchIntentForPackage(packageName)
		return NotificationCompat.Builder(this, CHANNEL_ID)
			.withClaraAppearance(this)
			.setSmallIcon(clara.app.system.R.drawable.ic_stat_clara)
			.setContentTitle("Clara meeting recording")
			.setContentText(text)
			.setOnlyAlertOnce(true)
			.setOngoing(true)
			.setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
			.setCategory(NotificationCompat.CATEGORY_SERVICE)
			.apply {
				if (launch != null) {
					setContentIntent(
						PendingIntent.getActivity(
							this@MeetingRecordingService,
							20,
							launch,
							PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
						),
					)
				}
				if (current is MeetingRecordingState.Recording) {
					addAction(
						if (current.paused) android.R.drawable.ic_media_play else android.R.drawable.ic_media_pause,
						if (current.paused) "Resume" else "Pause",
						serviceAction(if (current.paused) ACTION_RESUME else ACTION_PAUSE, if (current.paused) 22 else 21),
					)
					if (current.elapsedMs >= MeetingRecordingStore.MIN_DURATION_MS) {
						addAction(android.R.drawable.checkbox_on_background, "Finish", serviceAction(ACTION_FINISH, 23))
					}
				}
				addAction(android.R.drawable.ic_menu_delete, "Discard", serviceAction(ACTION_DISCARD, 24))
			}
			.build()
	}

	private fun serviceAction(action: String, requestCode: Int): PendingIntent =
		PendingIntent.getService(
			this,
			requestCode,
			Intent(this, MeetingRecordingService::class.java).setAction(action),
			PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
		)

	companion object {
		internal const val ACTION_START = "clara.app.meeting.START"
		internal const val ACTION_PAUSE = "clara.app.meeting.PAUSE"
		internal const val ACTION_RESUME = "clara.app.meeting.RESUME"
		internal const val ACTION_FINISH = "clara.app.meeting.FINISH"
		internal const val ACTION_RECOVER = "clara.app.meeting.RECOVER"
		internal const val ACTION_DISCARD = "clara.app.meeting.DISCARD"
		internal const val EXTRA_TITLE = "title"
		internal const val CHANNEL_ID = "clara_meeting_recording"
		private const val NOTIFICATION_ID = 8
		private val mutableState = MutableStateFlow<MeetingRecordingState>(MeetingRecordingState.Idle())
		val state: StateFlow<MeetingRecordingState> = mutableState.asStateFlow()

		internal fun restore(context: Context) {
			val current = mutableState.value
			if (current !is MeetingRecordingState.Idle || current.notice != null) return
			val restored = MeetingRecordingStore(context.applicationContext).restore()
			when {
				restored.cleanupFailedId != null ->
					mutableState.value = MeetingRecordingState.Failed(restored.cleanupFailedId, DISCARD_FAILURE, recoverable = false)
				restored.recording != null -> mutableState.value = MeetingRecordingState.Ready(restored.recording)
				restored.recoverable != null -> {
					val meeting = restored.recoverable
					mutableState.value = MeetingRecordingState.Finalizing(meeting.target.id, meeting.target.title, meeting.durationMs)
					runCatching {
						ContextCompat.startForegroundService(
							context,
							Intent(context, MeetingRecordingService::class.java).setAction(ACTION_RECOVER),
						)
					}.onFailure(::reportCommandFailure)
				}
				restored.interruptedDraftDiscarded -> mutableState.value = MeetingRecordingState.Idle("An interrupted meeting had no completed audio and was discarded.")
				else -> mutableState.value = MeetingRecordingState.Idle()
			}
		}

		internal fun replaceReadyRecording(recording: MeetingRecording) {
			val current = mutableState.value as? MeetingRecordingState.Ready ?: return
			if (current.recording.id == recording.id) mutableState.value = current.copy(recording = recording)
		}

		internal fun reportCommandFailure(error: Throwable) {
			val id =
				(mutableState.value as? MeetingRecordingState.Finalizing)?.meetingId
					?: (mutableState.value as? MeetingRecordingState.Recording)?.meetingId
			mutableState.value = MeetingRecordingState.Failed(id, error.message ?: "Meeting controls are unavailable", id != null)
		}

		internal fun reportDiscardFailure(id: String?) {
			mutableState.value = MeetingRecordingState.Failed(id, DISCARD_FAILURE, recoverable = false)
		}

		internal fun resetState() {
			mutableState.value = MeetingRecordingState.Idle()
		}

		internal fun formatDuration(durationMs: Long): String {
			val totalSeconds = durationMs.coerceAtLeast(0L) / 1_000L
			val hours = totalSeconds / 3_600L
			val minutes = totalSeconds % 3_600L / 60L
			val seconds = totalSeconds % 60L
			return if (hours > 0L) "%d:%02d:%02d".format(hours, minutes, seconds) else "%d:%02d".format(minutes, seconds)
		}

		private const val DISCARD_FAILURE = "The meeting recording could not be deleted. Free storage and try Discard again."
	}
}
