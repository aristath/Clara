package clara.app.system.accessibility

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.provider.Settings

data class AccessibilityAppPolicy(
	val packageName: String,
	val label: String,
	val allowed: Boolean,
	val protectedReason: String? = null,
)

data class AccessibilityPolicyState(
	val consented: Boolean,
	val serviceEnabled: Boolean,
	val revision: Long,
	val allowedPackages: Set<String>,
)

sealed interface AccessibilityAuthorityDecision {
	data object Allowed : AccessibilityAuthorityDecision

	data class Blocked(val reason: String) : AccessibilityAuthorityDecision
}

class AccessibilityPolicyStore(
	context: Context,
) {
	private val appContext = context.applicationContext
	private val preferences = appContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

	fun state(): AccessibilityPolicyState =
		AccessibilityPolicyState(
			consented = preferences.getBoolean(KEY_CONSENTED, false),
			serviceEnabled = serviceEnabled(appContext),
			revision = preferences.getLong(KEY_REVISION, 0),
			allowedPackages = preferences.getStringSet(KEY_ALLOWED_PACKAGES, emptySet()).orEmpty().toSet() - appContext.packageName,
		)

	fun acceptPrimer(): Boolean = update { putBoolean(KEY_CONSENTED, true) }

	fun setPackageAllowed(
		packageName: String,
		allowed: Boolean,
	): Boolean {
		require(validAndroidPackage(packageName) && packageName != appContext.packageName)
		val packages = state().allowedPackages.toMutableSet()
		if (allowed) packages += packageName else packages -= packageName
		return update { putStringSet(KEY_ALLOWED_PACKAGES, packages) }
	}

	fun disable(): Boolean =
		update {
			putBoolean(KEY_CONSENTED, false)
			remove(KEY_ALLOWED_PACKAGES)
		}

	fun clear(): Boolean = preferences.edit().clear().commit()

	fun decision(workflow: AccessibilityWorkflow): AccessibilityAuthorityDecision {
		val state = state()
		if (!state.consented) return AccessibilityAuthorityDecision.Blocked("Device control is off in Clara.")
		if (!state.serviceEnabled) return AccessibilityAuthorityDecision.Blocked("Clara's Android accessibility service is off.")
		val missing = workflow.allowedPackages.filterNot(state.allowedPackages::contains)
		if (missing.isNotEmpty()) {
			return AccessibilityAuthorityDecision.Blocked(
				"Not allowed for ${missing.joinToString { appLabel(it) }}.",
			)
		}
		return AccessibilityAuthorityDecision.Allowed
	}

	fun installedApps(): List<AccessibilityAppPolicy> {
		val manager = appContext.packageManager
		val allowed = state().allowedPackages
		val launchable =
			manager.queryIntentActivities(
				Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER),
				PackageManager.ResolveInfoFlags.of(0),
			)
		val policies =
			launchable
				.mapNotNull { resolve ->
					val info = resolve.activityInfo?.applicationInfo ?: return@mapNotNull null
					if (info.packageName == appContext.packageName) return@mapNotNull null
					AccessibilityAppPolicy(
						packageName = info.packageName,
						label = manager.getApplicationLabel(info).toString().trim().ifEmpty { info.packageName },
						allowed = info.packageName in allowed,
						protectedReason = protectedReason(info, manager.getApplicationLabel(info).toString()),
					)
				}
				.distinctBy(AccessibilityAppPolicy::packageName)
				.sortedWith(compareByDescending<AccessibilityAppPolicy> { it.allowed }.thenBy(String.CASE_INSENSITIVE_ORDER) { it.label })
		pruneMissingPackages(policies.map(AccessibilityAppPolicy::packageName).toSet())
		return policies
	}

	fun appLabel(packageName: String): String =
		runCatching {
			val info = appContext.packageManager.getApplicationInfo(packageName, PackageManager.ApplicationInfoFlags.of(0))
			appContext.packageManager.getApplicationLabel(info).toString().trim()
		}.getOrNull()?.takeIf(String::isNotEmpty) ?: packageName

	fun authorityFingerprint(workflowFingerprint: String): String = "$workflowFingerprint:${state().revision}"

	private fun pruneMissingPackages(installed: Set<String>) {
		val retained = state().allowedPackages.intersect(installed)
		if (retained != state().allowedPackages) update { putStringSet(KEY_ALLOWED_PACKAGES, retained) }
	}

	private fun update(block: android.content.SharedPreferences.Editor.() -> Unit): Boolean =
		preferences.edit().let { editor ->
			block(editor)
			editor.putLong(KEY_REVISION, preferences.getLong(KEY_REVISION, 0) + 1)
			editor.commit()
		}

	companion object {
		const val SERVICE_CLASS = "clara.app.system.accessibility.ClaraAccessibilityService"
		private const val PREFS = "clara_accessibility_policy"
		private const val KEY_CONSENTED = "consented"
		private const val KEY_ALLOWED_PACKAGES = "allowed_packages"
		private const val KEY_REVISION = "revision"
		private val PROTECTED_TOKENS =
			setOf("bank", "banking", "wallet", "finance", "money", "authenticator", "authentication", "2fa", "password", "passkey", "admin", "devicepolicy", "settings")

		fun serviceEnabled(context: Context): Boolean {
			val expected = ComponentName(context.packageName, SERVICE_CLASS)
			val enabled = Settings.Secure.getString(context.contentResolver, Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES).orEmpty()
			return enabled
				.split(':')
				.mapNotNull(ComponentName::unflattenFromString)
				.any { it == expected } &&
				Settings.Secure.getInt(context.contentResolver, Settings.Secure.ACCESSIBILITY_ENABLED, 0) == 1
		}

		fun settingsIntent(@Suppress("UNUSED_PARAMETER") context: Context): Intent = Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)

		internal fun validAndroidPackage(value: String): Boolean = ANDROID_PACKAGE.matches(value)

		internal fun protectedReason(
			info: ApplicationInfo,
			label: String,
		): String? {
			if (info.packageName in ALWAYS_PROTECTED_PACKAGES) return "System or administrative app"
			val searchable = "${info.packageName} $label".lowercase()
			return when {
				setOf("bank", "banking", "wallet", "finance", "money").any { token -> token in searchable } -> "Financial app"
				PROTECTED_TOKENS.any { token -> token in searchable } -> "Sensitive app"
				else -> null
			}
		}

		private val ANDROID_PACKAGE = Regex("^[A-Za-z][A-Za-z0-9_]*(?:\\.[A-Za-z0-9_]+)+$")
		private val ALWAYS_PROTECTED_PACKAGES =
			setOf(
				"com.android.settings",
				"com.google.android.permissioncontroller",
				"com.android.permissioncontroller",
				"com.android.systemui",
				"com.google.android.apps.authenticator2",
			)
	}
}

internal fun sensitiveConfirmationIsFresh(
	now: Long,
	confirmedAt: Long?,
	expiresAt: Long,
): Boolean = confirmedAt != null && confirmedAt <= now && now - confirmedAt <= BIOMETRIC_CONFIRMATION_TTL_MS && now < expiresAt

private const val BIOMETRIC_CONFIRMATION_TTL_MS = 30_000L
