package clara.app.system.accessibility

import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class AccessibilityPolicyStoreInstrumentedTest {
	private val context = ApplicationProvider.getApplicationContext<android.content.Context>()
	private val store = AccessibilityPolicyStore(context)

	@Before
	fun setUp() {
		assertTrue(store.clear())
	}

	@After
	fun tearDown() {
		assertTrue(store.clear())
	}

	@Test
	fun authorityChangesAreDurableBeforeTheyReturnSuccess() {
		assertTrue(store.acceptPrimer())
		assertTrue(store.state().consented)

		assertTrue(store.setPackageAllowed("org.example.notes", true))
		assertEquals(setOf("org.example.notes"), store.state().allowedPackages)

		assertTrue(store.disable())
		assertFalse(store.state().consented)
		assertTrue(store.state().allowedPackages.isEmpty())
	}
}
