package clara.app.ui.screen

import android.app.Activity
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.MediaRecorder
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.net.Uri
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.SystemClock
import android.view.WindowManager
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

sealed interface ScreenRecordingState {
	data class Idle(val notice: String? = null) : ScreenRecordingState

	data class Recording(
		val recordingId: String,
		val elapsedMs: Long,
		val paused: Boolean,
	) : ScreenRecordingState

	data class Ready(
		val recording: ScreenRecording,
		val notice: String? = null,
	) : ScreenRecordingState

	data class Failed(
		val message: String,
		val retainedId: String? = null,
	) : ScreenRecordingState
}

interface ScreenRecorder {
	val state: StateFlow<ScreenRecordingState>

	fun restore()
	fun captureIntent(): Intent
	fun start(resultCode: Int, data: Intent?)
	fun pause()
	fun resume()
	fun finish()
	fun discard()
	fun contentUri(recording: ScreenRecording): Uri
}

class AndroidScreenRecorder internal constructor(
	context: Context,
	private val discardStored: (String?) -> Boolean,
) : ScreenRecorder {
	constructor(context: Context) : this(context, ScreenRecordingStore(context.applicationContext)::discard)

	private val appContext = context.applicationContext
	private val projectionManager = appContext.getSystemService(MediaProjectionManager::class.java)

	override val state: StateFlow<ScreenRecordingState> = ScreenRecordingService.state

	override fun restore() = ScreenRecordingService.restore(appContext)

	override fun captureIntent(): Intent = projectionManager.createScreenCaptureIntent()

	override fun start(
		resultCode: Int,
		data: Intent?,
	) {
		if (resultCode != Activity.RESULT_OK || data == null) return
		if (state.value is ScreenRecordingState.Recording || state.value is ScreenRecordingState.Ready) return
		val intent =
			Intent(appContext, ScreenRecordingService::class.java)
				.setAction(ScreenRecordingService.ACTION_START)
				.putExtra(ScreenRecordingService.EXTRA_RESULT_CODE, resultCode)
				.putExtra(ScreenRecordingService.EXTRA_RESULT_DATA, data)
		runCatching { ContextCompat.startForegroundService(appContext, intent) }
			.onFailure(ScreenRecordingService::reportCommandFailure)
	}

	override fun pause() = command(ScreenRecordingService.ACTION_PAUSE)

	override fun resume() = command(ScreenRecordingService.ACTION_RESUME)

	override fun finish() = command(ScreenRecordingService.ACTION_FINISH)

	override fun discard() {
		when (val current = state.value) {
			is ScreenRecordingState.Recording -> command(ScreenRecordingService.ACTION_DISCARD)
			is ScreenRecordingState.Ready -> {
				if (runCatching { discardStored(current.recording.id) }.getOrDefault(false)) ScreenRecordingService.resetState()
				else ScreenRecordingService.reportDiscardFailure(current.recording.id)
			}
			is ScreenRecordingState.Failed -> {
				val id = current.retainedId
				if (id == null || runCatching { discardStored(id) }.getOrDefault(false)) ScreenRecordingService.resetState()
				else ScreenRecordingService.reportDiscardFailure(id)
			}
			is ScreenRecordingState.Idle -> ScreenRecordingService.resetState()
		}
	}

	override fun contentUri(recording: ScreenRecording): Uri = ScreenRecordingStore(appContext).contentUri(appContext, recording)

	private fun command(action: String) {
		runCatching { appContext.startService(Intent(appContext, ScreenRecordingService::class.java).setAction(action)) }
			.onFailure(ScreenRecordingService::reportCommandFailure)
	}
}

/** Owns one user-consented MediaProjection and publishes only a finalized MP4. */
class ScreenRecordingService : Service(), MediaRecorder.OnInfoListener, MediaRecorder.OnErrorListener {
	private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
	private val main = Handler(Looper.getMainLooper())
	private val store by lazy { ScreenRecordingStore(this) }
	private var projection: MediaProjection? = null
	private var projectionCallback: MediaProjection.Callback? = null
	private var virtualDisplay: VirtualDisplay? = null
	private var recorder: MediaRecorder? = null
	private var target: ScreenRecordingTarget? = null
	private var timer: Job? = null
	private var accumulatedMs = 0L
	private var resumedAt = 0L
	private var stopping = false
	private var lastNotificationSecond = -1L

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
			ACTION_START -> startCapture(intent)
			ACTION_PAUSE -> if (recorder == null) stopSelf(startId) else pauseCapture()
			ACTION_RESUME -> if (recorder == null) stopSelf(startId) else resumeCapture()
			ACTION_FINISH -> if (recorder == null) stopSelf(startId) else finishCapture()
			ACTION_DISCARD -> discardCapture()
			else -> stopSelf(startId)
		}
		return START_NOT_STICKY
	}

	private fun startCapture(intent: Intent) {
		// A second approval result can arrive if the consent activity was opened
		// twice. Keep the active projection and its foreground notification intact.
		if (recorder != null) return
		ServiceCompat.startForeground(
			this,
			NOTIFICATION_ID,
			notification("Preparing screen recording…", paused = false),
			ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION,
		)
		if (mutableState.value is ScreenRecordingState.Ready) {
			stopForeground(STOP_FOREGROUND_REMOVE)
			stopSelf()
			return
		}
		val resultCode = intent.getIntExtra(EXTRA_RESULT_CODE, Activity.RESULT_CANCELED)
		val resultData = intent.getParcelableExtra(EXTRA_RESULT_DATA, Intent::class.java)
		if (resultCode != Activity.RESULT_OK || resultData == null) {
			fail("Android did not grant this screen-recording session.")
			return
		}
		try {
			val bounds = getSystemService(WindowManager::class.java).maximumWindowMetrics.bounds
			val dimensions = recordingDimensions(bounds.width(), bounds.height())
			val density = resources.configuration.densityDpi
			val prepared = store.prepare(dimensions.width, dimensions.height)
			val mediaRecorder =
				MediaRecorder(this).apply {
					setVideoSource(MediaRecorder.VideoSource.SURFACE)
					setOutputFormat(MediaRecorder.OutputFormat.MPEG_4)
					setVideoEncoder(MediaRecorder.VideoEncoder.H264)
					setVideoSize(dimensions.width, dimensions.height)
					setVideoFrameRate(FRAME_RATE)
					setVideoEncodingBitRate(videoBitRate(dimensions))
					setMaxDuration(ScreenRecordingStore.MAX_DURATION_MS.toInt())
					setMaxFileSize(ScreenRecordingStore.MAX_FILE_BYTES)
					setOutputFile(prepared.partialFile.absolutePath)
					setOnInfoListener(this@ScreenRecordingService)
					setOnErrorListener(this@ScreenRecordingService)
					prepare()
				}
			target = prepared
			recorder = mediaRecorder
			val mediaProjection =
				checkNotNull(getSystemService(MediaProjectionManager::class.java).getMediaProjection(resultCode, resultData)) {
					"Android did not create the approved screen-sharing session"
				}
			val callback =
				object : MediaProjection.Callback() {
					override fun onStop() {
						main.post {
							if (!stopping && recorder != null) {
								if (elapsedNow() >= ScreenRecordingStore.MIN_DURATION_MS) {
									finishCapture("Screen sharing ended from Android.", projectionAlreadyStopped = true)
								} else {
									failCapture("Android ended screen sharing before a recording could be saved.", projectionAlreadyStopped = true)
								}
							}
						}
					}
				}
			mediaProjection.registerCallback(callback, main)
			projection = mediaProjection
			projectionCallback = callback
			virtualDisplay =
				mediaProjection.createVirtualDisplay(
					"Clara screen recording",
					dimensions.width,
					dimensions.height,
					density,
					DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
					mediaRecorder.surface,
					null,
					main,
				)
			mediaRecorder.start()
			accumulatedMs = 0
			resumedAt = SystemClock.elapsedRealtime()
			mutableState.value = ScreenRecordingState.Recording(prepared.id, 0, paused = false)
			startTimer()
			updateNotification()
		} catch (error: Throwable) {
			releaseCapture(stopProjection = true)
			val id = target?.id
			val discarded = runCatching { store.discard(id) }.getOrDefault(false)
			target = null
			fail(if (discarded) screenRecordingError(error) else DISCARD_FAILURE, if (discarded) null else id)
		}
	}

	private fun pauseCapture() {
		val current = mutableState.value as? ScreenRecordingState.Recording ?: return
		if (current.paused) return
		try {
			recorder?.pause() ?: return
			accumulatedMs = elapsedNow()
			resumedAt = 0
			mutableState.value = current.copy(elapsedMs = accumulatedMs, paused = true)
			updateNotification()
		} catch (error: Throwable) {
			failCapture(error.message ?: "The screen recording could not be paused.")
		}
	}

	private fun resumeCapture() {
		val current = mutableState.value as? ScreenRecordingState.Recording ?: return
		if (!current.paused) return
		try {
			recorder?.resume() ?: return
			resumedAt = SystemClock.elapsedRealtime()
			mutableState.value = current.copy(paused = false)
			updateNotification()
		} catch (error: Throwable) {
			failCapture(error.message ?: "The screen recording could not resume.")
		}
	}

	private fun finishCapture(
		notice: String? = null,
		projectionAlreadyStopped: Boolean = false,
	) {
		val currentTarget = target ?: return
		val duration = elapsedNow().coerceAtMost(ScreenRecordingStore.MAX_DURATION_MS)
		stopping = true
		try {
			recorder?.stop()
			releaseCapture(stopProjection = !projectionAlreadyStopped)
			val recording = store.finish(currentTarget, duration)
			target = null
			mutableState.value = ScreenRecordingState.Ready(recording, notice)
			stopForeground(STOP_FOREGROUND_REMOVE)
			stopSelf()
		} catch (_: Throwable) {
			releaseCapture(stopProjection = !projectionAlreadyStopped)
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
		releaseCapture(stopProjection = true)
		val id = target?.id ?: (mutableState.value as? ScreenRecordingState.Ready)?.recording?.id
		val discarded = runCatching { store.discard(id) }.getOrDefault(false)
		target = null
		mutableState.value = if (discarded) ScreenRecordingState.Idle() else ScreenRecordingState.Failed(DISCARD_FAILURE, id)
		stopForeground(STOP_FOREGROUND_REMOVE)
		stopSelf()
		stopping = false
	}

	private fun failCapture(
		message: String,
		projectionAlreadyStopped: Boolean = false,
	) {
		stopping = true
		releaseCapture(stopProjection = !projectionAlreadyStopped)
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
		mutableState.value = ScreenRecordingState.Failed(message, retainedId)
		stopForeground(STOP_FOREGROUND_REMOVE)
		stopSelf()
	}

	private fun releaseCapture(stopProjection: Boolean) {
		timer?.cancel()
		timer = null
		virtualDisplay?.release()
		virtualDisplay = null
		runCatching { recorder?.reset() }
		runCatching { recorder?.release() }
		recorder = null
		val currentProjection = projection
		projectionCallback?.let { callback -> runCatching { currentProjection?.unregisterCallback(callback) } }
		projectionCallback = null
		projection = null
		if (stopProjection) runCatching { currentProjection?.stop() }
		resumedAt = 0
	}

	private fun elapsedNow(): Long =
		(accumulatedMs + if (resumedAt > 0) SystemClock.elapsedRealtime() - resumedAt else 0)
			.coerceIn(0, ScreenRecordingStore.MAX_DURATION_MS)

	private fun startTimer() {
		timer?.cancel()
		timer =
			scope.launch {
				while (isActive) {
					delay(200)
					val current = mutableState.value as? ScreenRecordingState.Recording ?: break
					mutableState.value = current.copy(elapsedMs = elapsedNow())
					val second = elapsedNow() / 1_000
					if (second != lastNotificationSecond) {
						lastNotificationSecond = second
						updateNotification()
					}
				}
			}
	}

	override fun onInfo(
		mr: MediaRecorder?,
		what: Int,
		extra: Int,
	) {
		if (what == MediaRecorder.MEDIA_RECORDER_INFO_MAX_DURATION_REACHED || what == MediaRecorder.MEDIA_RECORDER_INFO_MAX_FILESIZE_REACHED) {
			finishCapture("Recording stopped at Android’s safety limit.")
		}
	}

	override fun onError(
		mr: MediaRecorder?,
		what: Int,
		extra: Int,
	) = failCapture("Screen recording stopped unexpectedly. Try again.")

	override fun onDestroy() {
		if (recorder != null && !stopping) {
			releaseCapture(stopProjection = true)
			val id = target?.id
			val discarded = runCatching { store.discard(id) }.getOrDefault(false)
			target = null
			mutableState.value =
				ScreenRecordingState.Failed(
					if (discarded) "Screen recording was interrupted before it could be saved." else DISCARD_FAILURE,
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
			NotificationChannel(CHANNEL_ID, "Screen recording", NotificationManager.IMPORTANCE_LOW).apply {
				description = "Visible controls while Clara records the screen"
				setShowBadge(false)
			},
		)
	}

	private fun updateNotification() {
		val current = mutableState.value as? ScreenRecordingState.Recording ?: return
		getSystemService(NotificationManager::class.java).notify(
			NOTIFICATION_ID,
			notification(
				if (current.paused) "Screen recording paused · ${formatDuration(current.elapsedMs)}" else "Recording screen · ${formatDuration(current.elapsedMs)}",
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
			.setContentTitle("Clara screen recording")
			.setContentText(text)
			.setOnlyAlertOnce(true)
			.setOngoing(true)
			.setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
			.setCategory(NotificationCompat.CATEGORY_SERVICE)
			.apply {
				if (launch != null) {
					setContentIntent(
						PendingIntent.getActivity(
							this@ScreenRecordingService,
							20,
							launch,
							PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
						),
					)
				}
			}
			.addAction(
				if (paused) android.R.drawable.ic_media_play else android.R.drawable.ic_media_pause,
				if (paused) "Resume" else "Pause",
				serviceAction(if (paused) ACTION_RESUME else ACTION_PAUSE, if (paused) 22 else 21),
			)
			.apply {
				if (elapsedNow() >= ScreenRecordingStore.MIN_DURATION_MS) {
					addAction(android.R.drawable.checkbox_on_background, "Finish", serviceAction(ACTION_FINISH, 23))
				}
			}
			.addAction(android.R.drawable.ic_menu_delete, "Discard", serviceAction(ACTION_DISCARD, 24))
			.build()
	}

	private fun serviceAction(
		action: String,
		requestCode: Int,
	): PendingIntent =
		PendingIntent.getService(
			this,
			requestCode,
			Intent(this, ScreenRecordingService::class.java).setAction(action),
			PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
		)

	companion object {
		internal const val ACTION_START = "clara.app.screen.START"
		internal const val ACTION_PAUSE = "clara.app.screen.PAUSE"
		internal const val ACTION_RESUME = "clara.app.screen.RESUME"
		internal const val ACTION_FINISH = "clara.app.screen.FINISH"
		internal const val ACTION_DISCARD = "clara.app.screen.DISCARD"
		internal const val EXTRA_RESULT_CODE = "resultCode"
		internal const val EXTRA_RESULT_DATA = "resultData"
		private const val CHANNEL_ID = "clara_screen_recording"
		private const val NOTIFICATION_ID = 7
		private const val FRAME_RATE = 30
		private val mutableState = MutableStateFlow<ScreenRecordingState>(ScreenRecordingState.Idle())
		val state: StateFlow<ScreenRecordingState> = mutableState.asStateFlow()

		internal fun restore(context: Context) {
			val current = mutableState.value
			if (current !is ScreenRecordingState.Idle || current.notice != null) return
			val restored = ScreenRecordingStore(context.applicationContext).restore()
			mutableState.value =
				when {
					restored.cleanupFailedId != null -> ScreenRecordingState.Failed(DISCARD_FAILURE, restored.cleanupFailedId)
					restored.recording != null -> ScreenRecordingState.Ready(restored.recording)
					restored.interruptedRecordingDiscarded -> ScreenRecordingState.Idle("An interrupted screen recording was discarded.")
					else -> ScreenRecordingState.Idle()
				}
		}

		internal fun reportCommandFailure(error: Throwable) {
			mutableState.value = ScreenRecordingState.Failed(screenRecordingError(error))
		}

		internal fun reportDiscardFailure(id: String?) {
			mutableState.value = ScreenRecordingState.Failed(DISCARD_FAILURE, id)
		}

		internal fun resetState() {
			mutableState.value = ScreenRecordingState.Idle()
		}

		internal fun formatDuration(durationMs: Long): String {
			val totalSeconds = durationMs.coerceAtLeast(0) / 1_000
			return "%d:%02d".format(totalSeconds / 60, totalSeconds % 60)
		}

		private const val DISCARD_FAILURE = "The screen recording could not be deleted. Free storage and try Discard again."
	}
}

internal fun videoBitRate(dimensions: RecordingDimensions): Int =
	when {
		dimensions.width * dimensions.height <= 1_280 * 720 -> 2_500_000
		else -> 5_000_000
	}

internal fun screenRecordingError(error: Throwable): String =
	when (error) {
		is SecurityException -> "Android refused this screen-recording session. Start it again and approve the system prompt."
		else -> error.message?.takeIf(String::isNotBlank) ?: "The screen recorder could not start."
	}
