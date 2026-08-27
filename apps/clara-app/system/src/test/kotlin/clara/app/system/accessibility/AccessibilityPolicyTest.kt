package clara.app.system.accessibility

import android.content.pm.ApplicationInfo
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class AccessibilityPolicyTest {
	@Test
	fun `package validation accepts exact Android names only`() {
		assertTrue(AccessibilityPolicyStore.validAndroidPackage("com.example.notes"))
		assertFalse(AccessibilityPolicyStore.validAndroidPackage("com.example.*"))
		assertFalse(AccessibilityPolicyStore.validAndroidPackage("https://example.com"))
		assertFalse(AccessibilityPolicyStore.validAndroidPackage("notes"))
	}

	@Test
	fun `sensitive app classification is conservative and explainable`() {
		val ordinary = ApplicationInfo().apply { packageName = "com.example.notes"; category = ApplicationInfo.CATEGORY_PRODUCTIVITY }
		val finance = ApplicationInfo().apply { packageName = "com.example.money"; category = ApplicationInfo.CATEGORY_UNDEFINED }
		val authenticator = ApplicationInfo().apply { packageName = "com.example.authenticator"; category = ApplicationInfo.CATEGORY_UNDEFINED }

		assertNull(AccessibilityPolicyStore.protectedReason(ordinary, "Notes"))
		assertEquals("Financial app", AccessibilityPolicyStore.protectedReason(finance, "Money"))
		assertEquals("Sensitive app", AccessibilityPolicyStore.protectedReason(authenticator, "Codes"))
	}

	@Test
	fun `biometric confirmation expires and rejects future timestamps`() {
		assertTrue(sensitiveConfirmationIsFresh(now = 20_000, confirmedAt = 10_000, expiresAt = 30_000))
		assertFalse(sensitiveConfirmationIsFresh(now = 40_001, confirmedAt = 10_000, expiresAt = 50_000))
		assertFalse(sensitiveConfirmationIsFresh(now = 20_000, confirmedAt = 20_001, expiresAt = 30_000))
		assertFalse(sensitiveConfirmationIsFresh(now = 30_000, confirmedAt = 20_000, expiresAt = 30_000))
		assertFalse(sensitiveConfirmationIsFresh(now = 20_000, confirmedAt = null, expiresAt = 30_000))
	}
}
