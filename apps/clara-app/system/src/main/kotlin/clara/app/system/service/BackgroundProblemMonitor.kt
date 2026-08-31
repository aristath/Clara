package clara.app.system.service

import android.content.Context
import clara.app.system.notifications.ClaraNotifications
import clara.app.system.sync.MirrorDb
import java.security.MessageDigest

internal data class BackgroundProblemState(
	val firstFailureAt: Long = 0,
	val consecutiveFailures: Int = 0,
	val outageAlerted: Boolean = false,
	val authAlerted: Boolean = false,
)

internal enum class BackgroundProblemAlert { AUTH_REJECTED, CLARA_UNREACHABLE }

internal data class BackgroundProblemTransition(
	val state: BackgroundProblemState,
	val alert: BackgroundProblemAlert? = null,
	val clearConnectionAlerts: Boolean = false,
)

internal fun backgroundProblemTransition(
	state: BackgroundProblemState,
	outcome: BackgroundSyncOutcome,
	now: Long,
	notificationsAvailable: Boolean = true,
): BackgroundProblemTransition =
	when (outcome) {
		BackgroundSyncOutcome.RETRY -> {
			val failures = state.consecutiveFailures + 1
			val firstFailureAt = state.firstFailureAt.takeIf { it > 0 } ?: now
			val shouldAlert =
				notificationsAvailable &&
					!state.outageAlerted &&
					failures >= OUTAGE_FAILURE_THRESHOLD &&
					now - firstFailureAt >= OUTAGE_MIN_DURATION_MS
			BackgroundProblemTransition(
				state.copy(
					firstFailureAt = firstFailureAt,
					consecutiveFailures = failures,
					outageAlerted = state.outageAlerted || shouldAlert,
				),
				alert = BackgroundProblemAlert.CLARA_UNREACHABLE.takeIf { shouldAlert },
			)
		}

		BackgroundSyncOutcome.AUTH_REJECTED ->
			BackgroundProblemTransition(
				state.copy(authAlerted = state.authAlerted || notificationsAvailable),
				alert = BackgroundProblemAlert.AUTH_REJECTED.takeIf { notificationsAvailable && !state.authAlerted },
			)

		BackgroundSyncOutcome.SYNCED,
		BackgroundSyncOutcome.NOT_PAIRED,
		-> BackgroundProblemTransition(BackgroundProblemState(), clearConnectionAlerts = true)

		BackgroundSyncOutcome.LIVE_CHANNEL_ACTIVE -> BackgroundProblemTransition(state)
	}

object BackgroundProblemMonitor {
	private const val PREFS = "background_problem_monitor"
	private const val KEY_FIRST_FAILURE_AT = "first_failure_at"
	private const val KEY_CONSECUTIVE_FAILURES = "consecutive_failures"
	private const val KEY_OUTAGE_ALERTED = "outage_alerted"
	private const val KEY_AUTH_ALERTED = "auth_alerted"
	private const val KEY_FAILED_OUTBOX_SIGNATURE = "failed_outbox_signature"
	private const val PROBLEM_AUTH = "pairing-rejected"
	private const val PROBLEM_CONNECTION = "clara-unreachable"
	private const val PROBLEM_OUTBOX = "failed-changes"

	fun record(
		context: Context,
		outcome: BackgroundSyncOutcome,
		now: Long = System.currentTimeMillis(),
	) {
		val appContext = context.applicationContext
		val prefs = appContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
		val transition =
			backgroundProblemTransition(
				BackgroundProblemState(
					firstFailureAt = prefs.getLong(KEY_FIRST_FAILURE_AT, 0),
					consecutiveFailures = prefs.getInt(KEY_CONSECUTIVE_FAILURES, 0),
					outageAlerted = prefs.getBoolean(KEY_OUTAGE_ALERTED, false),
					authAlerted = prefs.getBoolean(KEY_AUTH_ALERTED, false),
				),
				outcome,
				now,
				ClaraNotifications.canPost(appContext),
			)
		prefs.edit()
			.putLong(KEY_FIRST_FAILURE_AT, transition.state.firstFailureAt)
			.putInt(KEY_CONSECUTIVE_FAILURES, transition.state.consecutiveFailures)
			.putBoolean(KEY_OUTAGE_ALERTED, transition.state.outageAlerted)
			.putBoolean(KEY_AUTH_ALERTED, transition.state.authAlerted)
			.apply()

		if (transition.clearConnectionAlerts) {
			ClaraNotifications.cancelProblem(appContext, PROBLEM_AUTH)
			ClaraNotifications.cancelProblem(appContext, PROBLEM_CONNECTION)
		}
		when (transition.alert) {
			BackgroundProblemAlert.AUTH_REJECTED ->
				ClaraNotifications.postProblem(
					appContext,
					PROBLEM_AUTH,
					"This phone needs to be paired again",
					"Clara rejected this phone's credentials. Open Connect to pair it again.",
				)

			BackgroundProblemAlert.CLARA_UNREACHABLE ->
				ClaraNotifications.postProblem(
					appContext,
					PROBLEM_CONNECTION,
					"Clara has been unreachable",
					"Scheduled Clara checks have failed for about an hour. Open Connect to see the current status.",
				)

			null -> Unit
		}
		if (outcome == BackgroundSyncOutcome.SYNCED) inspectFailedChanges(appContext, prefs)
	}

	fun clear(context: Context): Boolean {
		val appContext = context.applicationContext
		val cleared = appContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().clear().commit()
		ClaraNotifications.cancelProblem(appContext, PROBLEM_AUTH)
		ClaraNotifications.cancelProblem(appContext, PROBLEM_CONNECTION)
		ClaraNotifications.cancelProblem(appContext, PROBLEM_OUTBOX)
		return cleared
	}

	private fun inspectFailedChanges(
		context: Context,
		prefs: android.content.SharedPreferences,
	) {
		val failed = MirrorDb(context).use(MirrorDb::failedOutbox)
		if (failed.isEmpty()) {
			prefs.edit().remove(KEY_FAILED_OUTBOX_SIGNATURE).apply()
			ClaraNotifications.cancelProblem(context, PROBLEM_OUTBOX)
			return
		}
		if (!ClaraNotifications.canPost(context)) return
		val signature =
			MessageDigest
				.getInstance("SHA-256")
				.digest(failed.map { it.idemKey }.sorted().joinToString("\n").toByteArray())
				.joinToString("") { "%02x".format(it) }
		if (signature == prefs.getString(KEY_FAILED_OUTBOX_SIGNATURE, null)) return
		prefs.edit().putString(KEY_FAILED_OUTBOX_SIGNATURE, signature).apply()
		val count = failed.size
		ClaraNotifications.postProblem(
			context,
			PROBLEM_OUTBOX,
			if (count == 1) "A change needs your attention" else "$count changes need your attention",
			"Open Connect to retry or discard ${if (count == 1) "the failed change" else "these failed changes"}.",
		)
	}
}

private const val OUTAGE_FAILURE_THRESHOLD = 4
private const val OUTAGE_MIN_DURATION_MS = 45 * 60_000L
