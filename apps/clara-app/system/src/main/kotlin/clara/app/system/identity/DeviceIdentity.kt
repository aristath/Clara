package clara.app.system.identity

import android.content.Context
import java.io.File
import java.security.KeyFactory
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.spec.PKCS8EncodedKeySpec
import java.security.spec.X509EncodedKeySpec
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/**
 * The phone's device identity — Ed25519, born once (at first launch),
 * app-private. The box records the public key during pairing; everything the
 * app signs is authenticated with this key.
 *
 * Raw 32-byte public key = last 32 bytes of the SPKI DER (the same
 * convention the box uses for its identity).
 *
 * Storage v0 (0600 app-private files):
 *  - device_pubkey.bin    — raw 32-byte public key (public by definition)
 *  - device_identity.bin  — IV(12) ‖ AES-GCM(PKCS8 private key DER)
 *  - device_dek.bin       — the raw 32-byte AES DEK (v0: the file-permission
 *                           boundary is the protection layer; EncryptedFile
 *                           hardening is a later pass, not a semantic change)
 */
class DeviceIdentity(
	context: Context,
) {
	private val keyFile: File = File(context.filesDir, "device_identity.bin")
	private val dekFile: File = File(context.filesDir, "device_dek.bin")
	private val pubFile: File = File(context.filesDir, "device_pubkey.bin")

	val keyPair: KeyPair by lazy { loadOrCreate() }

	/** Raw 32-byte Ed25519 public key (what the box records and verifies). */
	val publicKeyRaw: ByteArray
		get() = pubFile.readBytes()

	val publicKeyBase64: String
		get() = android.util.Base64.encodeToString(publicKeyRaw, android.util.Base64.NO_WRAP)

	private fun loadOrCreate(): KeyPair {
		if (keyFile.exists() && dekFile.exists() && pubFile.exists()) {
			load()?.let { return it }
			// Corrupt/unreadable — start fresh (re-pairing required)
		}
		val fresh = create()
		save(fresh)
		return fresh
	}

	private fun create(): KeyPair {
		val kpg = KeyPairGenerator.getInstance("Ed25519")
		kpg.initialize(256)
		return kpg.generateKeyPair()
	}

	private fun load(): KeyPair? =
		try {
			val dek = SecretKeySpec(dekFile.readBytes(), "AES")
			val blob = keyFile.readBytes()
			val cipher = Cipher.getInstance("AES/GCM/NoPadding")
			cipher.init(Cipher.DECRYPT_MODE, dek, GCMParameterSpec(128, blob.copyOfRange(0, 12)))
			val privDer = cipher.doFinal(blob.copyOfRange(12, blob.size))
			val keyFactory = KeyFactory.getInstance("Ed25519")
			val privateKey = keyFactory.generatePrivate(PKCS8EncodedKeySpec(privDer))
			val rawPub = pubFile.readBytes()
			require(rawPub.size == 32) { "public key must be 32 bytes" }
			val publicKey = keyFactory.generatePublic(X509EncodedKeySpec(spkiWrap(rawPub)))
			KeyPair(publicKey, privateKey)
		} catch (_: Exception) {
			null
		}

	private fun save(kp: KeyPair) {
		val dek =
			KeyGenerator.getInstance("AES").let {
				it.init(256)
				it.generateKey()
			}
		val spki = kp.public.encoded
		val rawPub = spki.copyOfRange(spki.size - 32, spki.size)
		pubFile.writeBytes(rawPub)
		chmod(pubFile)
		dekFile.writeBytes(dek.encoded)
		chmod(dekFile)
		val cipher = Cipher.getInstance("AES/GCM/NoPadding")
		cipher.init(Cipher.ENCRYPT_MODE, dek)
		val iv = cipher.iv
		val privDer = cipher.doFinal(kp.private.encoded)
		keyFile.writeBytes(iv + privDer)
		chmod(keyFile)
	}

	private fun chmod(f: File) {
		f.setReadable(false, false)
		f.setWritable(false, false)
		f.setReadable(true, true)
		f.setWritable(true, true)
	}

	/** SPKI wrapper for a raw 32-byte Ed25519 public key: 302a300506032b6570032100 ‖ raw. */
	private fun spkiWrap(raw: ByteArray): ByteArray = hex("302a300506032b6570032100") + raw
}

private fun hex(s: String): ByteArray {
	val out = ByteArray(s.length / 2)
	for (i in out.indices) out[i] = s.substring(i * 2, i * 2 + 2).toInt(16).toByte()
	return out
}
