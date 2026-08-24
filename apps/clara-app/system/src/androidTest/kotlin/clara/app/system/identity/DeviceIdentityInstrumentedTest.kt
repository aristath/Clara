package clara.app.system.identity

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.bouncycastle.crypto.params.Ed25519PublicKeyParameters
import org.bouncycastle.crypto.signers.Ed25519Signer
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.util.Base64

@RunWith(AndroidJUnit4::class)
class DeviceIdentityInstrumentedTest {
	@Test
	fun keystoreBackedIdentityPersistsAndSignsPossessionProofs() {
		val context = ApplicationProvider.getApplicationContext<Context>()
		listOf("device_identity.bin", "device_dek.bin", "device_pubkey.bin").forEach { File(context.filesDir, it).delete() }
		val first = DeviceIdentity(context)
		val publicKey = first.publicKeyRaw
		val signature = Base64.getDecoder().decode(first.signAuthChallenge("challenge"))

		val verifier = Ed25519Signer()
		verifier.init(false, Ed25519PublicKeyParameters(publicKey, 0))
		val message = PhoneAuth.message("challenge", first.publicKeyBase64)
		verifier.update(message, 0, message.size)
		assertTrue(verifier.verifySignature(signature))

		val reopened = DeviceIdentity(context)
		assertArrayEquals(publicKey, reopened.publicKeyRaw)
		assertTrue(File(context.filesDir, "device_identity.bin").readBytes().copyOfRange(0, 4).contentEquals("CID1".toByteArray()))
		assertFalse(File(context.filesDir, "device_dek.bin").exists())
	}

	@Test
	fun clearingIdentityErasesFilesAndRotatesTheDeviceCredential() {
		val context = ApplicationProvider.getApplicationContext<Context>()
		DeviceIdentity.clear(context)
		val original = DeviceIdentity(context).publicKeyRaw

		DeviceIdentity.clear(context)
		assertFalse(File(context.filesDir, "device_identity.bin").exists())
		assertFalse(File(context.filesDir, "device_pubkey.bin").exists())

		val replacement = DeviceIdentity(context).publicKeyRaw
		assertFalse(original.contentEquals(replacement))
	}
}
