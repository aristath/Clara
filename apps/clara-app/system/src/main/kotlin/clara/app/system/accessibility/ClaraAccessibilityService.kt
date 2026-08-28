package clara.app.system.accessibility

import android.Manifest
import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.PixelFormat
import android.graphics.Path
import android.graphics.Rect
import android.graphics.drawable.GradientDrawable
import android.os.Bundle
import android.view.Gravity
import android.view.WindowManager
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import android.widget.Button
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import clara.app.system.R
import clara.app.system.device.PhoneDeviceCommand
import clara.app.system.device.PhoneDeviceCommandResult
import clara.app.system.device.PhoneDeviceCommands
import clara.app.system.notifications.ClaraAndroidAppearance
import clara.app.system.notifications.withClaraAppearance
import clara.app.system.service.ClaraBackgroundSync
import clara.app.system.sync.MirrorDb
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.nio.charset.StandardCharsets
import java.util.UUID
import kotlin.coroutines.resume

class ClaraAccessibilityService : AccessibilityService() {
	private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
	private var activeJob: Job? = null
	private var activeCommandId: String? = null
	private var stopReason: StopReason = StopReason.INTERRUPTED
	private var overlay: Button? = null

	override fun onServiceConnected() {
		super.onServiceConnected()
		INSTANCE = this
		createChannel()
		failInterruptedRuns()
	}

	override fun onAccessibilityEvent(event: AccessibilityEvent?) {
		// Deliberately do not inspect or retain events while no reviewed workflow is active.
		if (activeJob?.isActive != true) return
	}

	override fun onInterrupt() {
		stopActive(StopReason.INTERRUPTED)
	}

	override fun onDestroy() {
		if (INSTANCE === this) INSTANCE = null
		stopActive(StopReason.INTERRUPTED)
		scope.cancel()
		hideVisibleControl()
		super.onDestroy()
	}

	private fun request(commandId: String): Boolean {
		if (activeJob?.isActive == true) return false
		stopReason = StopReason.INTERRUPTED
		activeCommandId = commandId
		activeJob = scope.launch { execute(commandId) }
		return true
	}

	private suspend fun execute(commandId: String) {
		val db = MirrorDb(applicationContext)
		var terminalReported = false
		try {
			val envelope = PhoneDeviceCommands.envelope(db, commandId) ?: error("The reviewed workflow is no longer available.")
			val command = envelope.command
			val workflow = command.accessibilityWorkflow ?: error("The reviewed workflow is invalid.")
			val policy = AccessibilityPolicyStore(applicationContext)
			val authorityFingerprint = policy.authorityFingerprint(envelope.fingerprint)
			val run = db.phoneAccessibilityRun(commandId) ?: error("The workflow was not locally reviewed.")
			if (run.fingerprint != authorityFingerprint) error("The workflow or its app permissions changed after review.")
			if (command.expiresAt <= System.currentTimeMillis()) error("The reviewed workflow expired.")
			if (workflow.risk == AccessibilityRisk.SENSITIVE && !sensitiveConfirmationIsFresh(System.currentTimeMillis(), run.confirmedAt, command.expiresAt)) {
				error("Biometric confirmation expired before execution.")
			}
			when (val authority = policy.decision(workflow)) {
				AccessibilityAuthorityDecision.Allowed -> Unit
				is AccessibilityAuthorityDecision.Blocked -> error(authority.reason)
			}
			if (!db.claimPhoneAccessibilityRun(commandId, authorityFingerprint)) error("This reviewed workflow was already started.")
			audit(db, commandId, null, "started", null, buildJsonObject { put("step_count", workflow.steps.size) })
			showVisibleControl(command)
			for ((index, step) in workflow.steps.withIndex()) {
				ensureActiveAuthority(db, command, authorityFingerprint)
				audit(
					db,
					commandId,
					step.id,
					"step_started",
					step.packageName,
					buildJsonObject {
						put("index", index)
						put("action", step.action.name.lowercase())
						put("risk", step.risk.name.lowercase())
						step.selector?.let { put("selector_fields", selectorFields(it).joinToString(",")) }
					},
				)
				executeStep(db, commandId, step)
				ensureActiveAuthority(db, command, authorityFingerprint)
				if (!db.advancePhoneAccessibilityRun(commandId, index)) error("Workflow execution state changed unexpectedly.")
				audit(db, commandId, step.id, "step_succeeded", step.packageName, buildJsonObject { put("index", index) })
			}
			db.finishPhoneAccessibilityRun(commandId, "completed")
			audit(db, commandId, null, "completed", currentPackage(), buildJsonObject { put("step_count", workflow.steps.size) })
			PhoneDeviceCommands.report(
				applicationContext,
				db,
				commandId,
				PhoneDeviceCommandResult("executed", "Completed ${workflow.steps.size} reviewed device-control steps."),
			)
			terminalReported = true
		} catch (cancelled: CancellationException) {
			val stopped = stopReason == StopReason.USER
			finishFailure(db, commandId, if (stopped) "stopped" else "failed", if (stopped) "Stopped on this phone." else "Device control was interrupted.")
			terminalReported = true
		} catch (error: Throwable) {
			finishFailure(db, commandId, "failed", error.message ?: "Device control stopped safely.")
			terminalReported = true
		} finally {
			if (!terminalReported) finishFailure(db, commandId, "failed", "Device control ended before a result was recorded.")
			hideVisibleControl()
			cancelNotification()
			db.close()
			activeCommandId = null
			activeJob = null
		}
	}

	private fun ensureActiveAuthority(
		db: MirrorDb,
		command: PhoneDeviceCommand,
		authorityFingerprint: String,
	) {
		if (command.expiresAt <= System.currentTimeMillis()) error("The reviewed workflow expired.")
		val current = PhoneDeviceCommands.envelope(db, command.id) ?: error("The workflow was withdrawn by Clara Core.")
		val policy = AccessibilityPolicyStore(applicationContext)
		if (policy.authorityFingerprint(current.fingerprint) != authorityFingerprint) {
			error("The workflow or its app permissions changed during execution.")
		}
		when (val authority = policy.decision(checkNotNull(current.command.accessibilityWorkflow))) {
			AccessibilityAuthorityDecision.Allowed -> Unit
			is AccessibilityAuthorityDecision.Blocked -> error(authority.reason)
		}
	}

	private suspend fun executeStep(
		db: MirrorDb,
		commandId: String,
		step: AccessibilityStep,
	) {
		when (step.action) {
			AccessibilityAction.LAUNCH -> launchAndAwait(step.packageName)
			AccessibilityAction.WAIT -> {
				val node = awaitUniqueNode(step.packageName, checkNotNull(step.selector), checkNotNull(step.timeoutMs), db, commandId, step.id)
				if (node.isPassword) error("Password fields cannot be used by Clara device control.")
			}
			else -> {
				val root = expectedRoot(step.packageName)
				when (step.action) {
					AccessibilityAction.CLICK -> performNodeAction(root, checkNotNull(step.selector), AccessibilityNodeInfo.ACTION_CLICK, db, commandId, step)
					AccessibilityAction.LONG_CLICK -> performNodeAction(root, checkNotNull(step.selector), AccessibilityNodeInfo.ACTION_LONG_CLICK, db, commandId, step)
					AccessibilityAction.SET_TEXT -> setNodeText(root, checkNotNull(step.selector), checkNotNull(step.text), db, commandId, step)
					AccessibilityAction.SCROLL -> scroll(root, step, db, commandId)
					AccessibilityAction.GESTURE -> gesture(root, step, db, commandId)
					AccessibilityAction.GLOBAL_ACTION -> global(step)
					AccessibilityAction.LAUNCH,
					AccessibilityAction.WAIT,
					-> error("Unsupported step")
				}
			}
		}
	}

	private suspend fun launchAndAwait(packageName: String) {
		val intent = packageManager.getLaunchIntentForPackage(packageName) ?: error("${appLabel(packageName)} cannot be opened.")
		intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_REORDER_TO_FRONT)
		startActivity(intent)
		awaitPackage(packageName, WINDOW_TIMEOUT_MS)
	}

	private fun expectedRoot(packageName: String): AccessibilityNodeInfo {
		val root = rootInActiveWindow ?: error("The expected screen is not accessible. Clara stopped without guessing.")
		val actual = root.packageName?.toString()
		if (actual != packageName) error("Unexpected screen: expected ${appLabel(packageName)}, found ${actual?.let(::appLabel) ?: "another app"}.")
		return root
	}

	private suspend fun awaitPackage(
		packageName: String,
		timeoutMs: Long,
	) {
		val deadline = System.currentTimeMillis() + timeoutMs
		while (System.currentTimeMillis() < deadline) {
			if (currentPackage() == packageName) return
			delay(POLL_MS)
		}
		error("${appLabel(packageName)} did not reach the reviewed screen in time.")
	}

	private suspend fun awaitUniqueNode(
		packageName: String,
		selector: AccessibilitySelector,
		timeoutMs: Long,
		db: MirrorDb,
		commandId: String,
		stepId: String,
	): AccessibilityNodeInfo {
		val deadline = System.currentTimeMillis() + timeoutMs
		while (System.currentTimeMillis() < deadline) {
			val root = expectedRoot(packageName)
			val matches = exactMatches(root, selector)
			if (matches.size == 1) {
				audit(db, commandId, stepId, "observed", packageName, observationDetail(matches.single(), 1))
				return matches.single()
			}
			if (matches.size > 1) error("The reviewed control matched ${matches.size} elements. Clara stopped without guessing.")
			delay(POLL_MS)
		}
		error("The reviewed control did not appear in time.")
	}

	private fun performNodeAction(
		root: AccessibilityNodeInfo,
		selector: AccessibilitySelector,
		action: Int,
		db: MirrorDb,
		commandId: String,
		step: AccessibilityStep,
	) {
		val node = uniqueNode(root, selector)
		if (node.isPassword) error("Password fields cannot be used by Clara device control.")
		audit(db, commandId, step.id, "observed", step.packageName, observationDetail(node, 1))
		if (node.actionList.none { it.id == action } || !node.performAction(action)) {
			error("The reviewed control does not support ${step.action.name.lowercase().replace('_', ' ')}.")
		}
	}

	private fun setNodeText(
		root: AccessibilityNodeInfo,
		selector: AccessibilitySelector,
		text: String,
		db: MirrorDb,
		commandId: String,
		step: AccessibilityStep,
	) {
		val node = uniqueNode(root, selector)
		if (node.isPassword || !node.isEditable) error("Clara will not enter text into this control.")
		audit(db, commandId, step.id, "observed", step.packageName, observationDetail(node, 1))
		val arguments = Bundle().apply { putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text) }
		if (!node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, arguments)) error("Android refused to enter the reviewed text.")
	}

	private fun scroll(
		root: AccessibilityNodeInfo,
		step: AccessibilityStep,
		db: MirrorDb,
		commandId: String,
	) {
		val node = step.selector?.let { uniqueNode(root, it) } ?: root
		if (node.isPassword) error("Password fields cannot be used by Clara device control.")
		audit(db, commandId, step.id, "observed", step.packageName, observationDetail(node, 1))
		val action =
			when (checkNotNull(step.direction)) {
				AccessibilityScrollDirection.UP -> AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_UP.id
				AccessibilityScrollDirection.DOWN -> AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_DOWN.id
				AccessibilityScrollDirection.LEFT -> AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_LEFT.id
				AccessibilityScrollDirection.RIGHT -> AccessibilityNodeInfo.AccessibilityAction.ACTION_SCROLL_RIGHT.id
				AccessibilityScrollDirection.FORWARD -> AccessibilityNodeInfo.ACTION_SCROLL_FORWARD
				AccessibilityScrollDirection.BACKWARD -> AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD
			}
		if (node.actionList.none { it.id == action } || !node.performAction(action)) error("The reviewed control cannot scroll in that direction.")
	}

	private fun global(step: AccessibilityStep) {
		check(currentPackage() == step.packageName) { "The foreground app changed before the reviewed global action." }
		val action =
			when (checkNotNull(step.globalAction)) {
				AccessibilityGlobalAction.BACK -> GLOBAL_ACTION_BACK
				AccessibilityGlobalAction.HOME -> GLOBAL_ACTION_HOME
				AccessibilityGlobalAction.RECENTS -> GLOBAL_ACTION_RECENTS
				AccessibilityGlobalAction.NOTIFICATIONS -> GLOBAL_ACTION_NOTIFICATIONS
				AccessibilityGlobalAction.QUICK_SETTINGS -> GLOBAL_ACTION_QUICK_SETTINGS
			}
		if (!performGlobalAction(action)) error("Android refused the reviewed global action.")
	}

	private suspend fun gesture(
		root: AccessibilityNodeInfo,
		step: AccessibilityStep,
		db: MirrorDb,
		commandId: String,
	) {
		val node = uniqueNode(root, checkNotNull(step.selector))
		if (node.isPassword) error("Password fields cannot be used by Clara device control.")
		val bounds = Rect().also(node::getBoundsInScreen)
		if (bounds.isEmpty || bounds.width() < MIN_GESTURE_SIZE || bounds.height() < MIN_GESTURE_SIZE) {
			error("The reviewed control is not visibly large enough for a safe gesture.")
		}
		audit(db, commandId, step.id, "observed", step.packageName, observationDetail(node, 1))
		val left = bounds.left + bounds.width() * 0.2f
		val right = bounds.right - bounds.width() * 0.2f
		val top = bounds.top + bounds.height() * 0.2f
		val bottom = bounds.bottom - bounds.height() * 0.2f
		val centerX = bounds.exactCenterX()
		val centerY = bounds.exactCenterY()
		val path = Path()
		when (checkNotNull(step.gesture)) {
			AccessibilityGesture.TAP -> path.moveTo(centerX, centerY)
			AccessibilityGesture.SWIPE_UP -> { path.moveTo(centerX, bottom); path.lineTo(centerX, top) }
			AccessibilityGesture.SWIPE_DOWN -> { path.moveTo(centerX, top); path.lineTo(centerX, bottom) }
			AccessibilityGesture.SWIPE_LEFT -> { path.moveTo(right, centerY); path.lineTo(left, centerY) }
			AccessibilityGesture.SWIPE_RIGHT -> { path.moveTo(left, centerY); path.lineTo(right, centerY) }
		}
		val gesture =
			GestureDescription
				.Builder()
				.addStroke(GestureDescription.StrokeDescription(path, 0, checkNotNull(step.durationMs)))
				.build()
		val completed =
			suspendCancellableCoroutine { continuation ->
				val accepted =
					dispatchGesture(
						gesture,
						object : GestureResultCallback() {
							override fun onCompleted(gestureDescription: GestureDescription?) {
								if (continuation.isActive) continuation.resume(true)
							}

							override fun onCancelled(gestureDescription: GestureDescription?) {
								if (continuation.isActive) continuation.resume(false)
							}
						},
						null,
					)
				if (!accepted && continuation.isActive) continuation.resume(false)
			}
		if (!completed) error("Android cancelled the reviewed gesture.")
	}

	private fun uniqueNode(
		root: AccessibilityNodeInfo,
		selector: AccessibilitySelector,
	): AccessibilityNodeInfo {
		val matches = exactMatches(root, selector)
		if (matches.isEmpty()) error("The reviewed control is not present. Clara stopped without guessing.")
		if (matches.size > 1) error("The reviewed control matched ${matches.size} elements. Clara stopped without guessing.")
		return matches.single()
	}

	private fun exactMatches(
		root: AccessibilityNodeInfo,
		selector: AccessibilitySelector,
	): List<AccessibilityNodeInfo> {
		val queue = ArrayDeque<AccessibilityNodeInfo>()
		val matches = mutableListOf<AccessibilityNodeInfo>()
		queue += root
		while (queue.isNotEmpty()) {
			val node = queue.removeFirst()
			if (
				(selector.viewId == null || node.viewIdResourceName == selector.viewId) &&
				(selector.text == null || node.text?.toString() == selector.text) &&
				(selector.contentDescription == null || node.contentDescription?.toString() == selector.contentDescription) &&
				(selector.className == null || node.className?.toString() == selector.className)
			) {
				matches += node
			}
			for (index in 0 until node.childCount) node.getChild(index)?.let(queue::addLast)
		}
		return matches
	}

	private fun currentPackage(): String? = rootInActiveWindow?.packageName?.toString()

	private fun observationDetail(
		node: AccessibilityNodeInfo,
		matches: Int,
	) = buildJsonObject {
		put("match_count", matches)
		put("class_name", node.className?.toString().orEmpty())
		put("editable", node.isEditable)
		put("password", node.isPassword)
		val bounds = Rect().also(node::getBoundsInScreen)
		put("bounds", "${bounds.left},${bounds.top},${bounds.right},${bounds.bottom}")
	}

	private fun finishFailure(
		db: MirrorDb,
		commandId: String,
		runStatus: String,
		message: String,
	) {
		db.finishPhoneAccessibilityRun(commandId, runStatus)
		val eventType = if (runStatus == "stopped") "stopped" else "failed"
		audit(db, commandId, null, eventType, currentPackage(), buildJsonObject { put("reason", message.take(MAX_AUDIT_REASON)) })
		PhoneDeviceCommands.report(
			applicationContext,
			db,
			commandId,
			PhoneDeviceCommandResult(if (runStatus == "stopped") "denied" else "failed", message),
		)
	}

	private fun audit(
		db: MirrorDb,
		commandId: String,
		stepId: String?,
		type: String,
		packageName: String?,
		detail: kotlinx.serialization.json.JsonObject,
	) {
		val identity = "$commandId|${stepId.orEmpty()}|$type|${db.phoneAccessibilityAudit(commandId).count { it.stepId == stepId && it.eventType == type }}"
		val eventId = UUID.nameUUIDFromBytes(identity.toByteArray(StandardCharsets.UTF_8)).toString()
		db.appendPhoneAccessibilityAudit(
			MirrorDb.PhoneAccessibilityAuditEvent(eventId, commandId, stepId, type, packageName, System.currentTimeMillis(), detail),
		)
	}

	private fun failInterruptedRuns() {
		MirrorDb(applicationContext).use { db ->
			for (run in db.unfinishedPhoneAccessibilityRuns()) {
				finishFailure(db, run.commandId, "failed", "Device control was interrupted before completion and was not resumed.")
			}
		}
	}

	private fun showVisibleControl(command: PhoneDeviceCommand) {
		showNotification(command)
		val appearance = ClaraAndroidAppearance.palette(this)
		val button =
			Button(this).apply {
				text = "Clara  •  Stop"
				contentDescription = "Clara is controlling ${command.accessibilityWorkflow?.allowedPackages?.joinToString { appLabel(it) }}. Stop now."
				setTextColor(appearance.text)
				textSize = 14f
				minHeight = 0
				minWidth = 0
				setPadding(dp(18), dp(8), dp(18), dp(8))
				background =
					GradientDrawable().apply {
						color = android.content.res.ColorStateList.valueOf(appearance.base)
						setStroke(dp(1), appearance.accent)
						cornerRadius = dp(24).toFloat()
					}
				setOnClickListener { stopActive(StopReason.USER) }
			}
		val params =
			WindowManager.LayoutParams(
				WindowManager.LayoutParams.WRAP_CONTENT,
				WindowManager.LayoutParams.WRAP_CONTENT,
				WindowManager.LayoutParams.TYPE_ACCESSIBILITY_OVERLAY,
				WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL,
				PixelFormat.TRANSLUCENT,
			).apply {
				gravity = Gravity.TOP or Gravity.CENTER_HORIZONTAL
				y = dp(20)
			}
		getSystemService(WindowManager::class.java).addView(button, params)
		overlay = button
	}

	private fun hideVisibleControl() {
		overlay?.let { view -> runCatching { getSystemService(WindowManager::class.java).removeView(view) } }
		overlay = null
	}

	private fun showNotification(command: PhoneDeviceCommand) {
		if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return
		val stopIntent = Intent(this, AccessibilityStopReceiver::class.java).setAction(ACTION_STOP)
		val stop = PendingIntent.getBroadcast(this, NOTIFICATION_ID, stopIntent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
		val notification =
			NotificationCompat
				.Builder(this, CHANNEL)
				.withClaraAppearance(this)
				.setSmallIcon(R.drawable.ic_stat_clara)
				.setContentTitle("Clara device control is active")
				.setContentText(command.accessibilityWorkflow?.userRequest?.take(120))
				.setCategory(NotificationCompat.CATEGORY_SERVICE)
				.setOngoing(true)
				.setOnlyAlertOnce(true)
				.setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
				.addAction(R.drawable.ic_stat_clara, "Stop", stop)
				.build()
		NotificationManagerCompat.from(this).notify(NOTIFICATION_ID, notification)
	}

	private fun createChannel() {
		getSystemService(NotificationManager::class.java).createNotificationChannel(
			NotificationChannel(CHANNEL, "Device control", NotificationManager.IMPORTANCE_LOW).apply {
				description = "Visible while Clara operates another app"
				setShowBadge(false)
			},
		)
	}

	private fun cancelNotification() = NotificationManagerCompat.from(this).cancel(NOTIFICATION_ID)

	private fun stopActive(reason: StopReason) {
		stopReason = reason
		activeJob?.cancel()
	}

	private fun appLabel(packageName: String): String = AccessibilityPolicyStore(applicationContext).appLabel(packageName)

	private fun dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()

	private enum class StopReason { USER, INTERRUPTED }

	companion object {
		const val ACTION_STOP = "clara.app.action.STOP_ACCESSIBILITY_WORKFLOW"
		private const val CHANNEL = "clara_accessibility_control"
		private const val NOTIFICATION_ID = 0x434C4152
		private const val POLL_MS = 100L
		private const val WINDOW_TIMEOUT_MS = 10_000L
		private const val MAX_AUDIT_REASON = 500
		private const val MIN_GESTURE_SIZE = 8
		@Volatile private var INSTANCE: ClaraAccessibilityService? = null

		fun connected(): Boolean = INSTANCE != null

		internal fun request(commandId: String): Boolean = INSTANCE?.request(commandId) == true

		fun stop() = INSTANCE?.stopActive(StopReason.USER)
	}
}

class AccessibilityStopReceiver : BroadcastReceiver() {
	override fun onReceive(
		context: Context,
		intent: Intent,
	) {
		if (intent.action == ClaraAccessibilityService.ACTION_STOP) ClaraAccessibilityService.stop()
	}
}

internal fun selectorFields(selector: AccessibilitySelector): List<String> =
	buildList {
		if (selector.viewId != null) add("view_id")
		if (selector.text != null) add("text")
		if (selector.contentDescription != null) add("content_description")
		if (selector.className != null) add("class_name")
	}
