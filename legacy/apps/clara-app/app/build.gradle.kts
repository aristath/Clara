import java.util.Properties
import java.io.File

plugins { id("com.android.application"); id("org.jetbrains.kotlin.android"); id("com.google.gms.google-services") }
val configureFirebase by tasks.registering(Exec::class) {
    val repository = rootProject.projectDir.resolve("../..")
    workingDir(repository)
    commandLine("node", "scripts/configure-firebase.mjs", "--android")
    inputs.file(repository.resolve(".env")).optional()
    inputs.file(repository.resolve("scripts/firebase-config.ts"))
    inputs.file(repository.resolve("scripts/configure-firebase.mjs"))
    outputs.files(repository.resolve(".firebaserc"), repository.resolve("data/firebase.json"), project.file("google-services.json"))
}
tasks.matching { it.name.endsWith("GoogleServices") }.configureEach { dependsOn(configureFirebase) }
val releaseSigningFile =
	file(
		"${System.getProperty("user.home")}/.config/clara/android-release.properties",
	)
val releaseSigning = Properties()
if (releaseSigningFile.isFile) releaseSigningFile.inputStream().use(releaseSigning::load)
fun releaseSigningPath(name: String) =
	releaseSigning.getProperty(name)?.trim()?.takeIf(String::isNotEmpty)?.let { configured ->
		File(configured).let { if (it.isAbsolute) it else releaseSigningFile.parentFile.resolve(configured) }
	}
fun releaseSigningSecret(name: String) =
	releaseSigning.getProperty(name)?.takeIf(String::isNotBlank)
		?: releaseSigningPath("${name}File")?.takeIf { it.isFile }?.readText()?.trim()?.takeIf(String::isNotEmpty)
val releaseStoreFile = releaseSigningPath("storeFile")
val releaseStorePassword = releaseSigningSecret("storePassword")
val releaseKeyAlias = releaseSigning.getProperty("keyAlias")?.trim()?.takeIf(String::isNotEmpty)
val releaseKeyPassword = releaseSigningSecret("keyPassword")
val hasReleaseSigning =
	releaseStoreFile != null && releaseStorePassword != null && releaseKeyAlias != null && releaseKeyPassword != null

android {
    namespace = "clara.app"
    compileSdk = 36
    defaultConfig { applicationId = "clara.app"; minSdk = 26; targetSdk = 36; versionCode = 26111301; versionName = "2026.11.13.1"; testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner" }
    signingConfigs { if (hasReleaseSigning) { create("release") { storeFile = releaseStoreFile; storePassword = releaseStorePassword; keyAlias = releaseKeyAlias; keyPassword = releaseKeyPassword; enableV1Signing = true; enableV2Signing = true; enableV3Signing = true } } }
    buildTypes { release { if (hasReleaseSigning) signingConfig = signingConfigs.getByName("release"); isMinifyEnabled = true; isShrinkResources = true; proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro") } }
    compileOptions { sourceCompatibility = JavaVersion.VERSION_17; targetCompatibility = JavaVersion.VERSION_17 }
}
dependencies {
    constraints { implementation("androidx.fragment:fragment:1.9.1") { because("Activity result contracts require Fragment 1.3 or newer, including FCM's transitive dependency.") } }
    implementation(platform("com.google.firebase:firebase-bom:35.1.0"))
    implementation("com.google.firebase:firebase-messaging")
    implementation("androidx.work:work-runtime-ktx:2.10.5")
    implementation("androidx.activity:activity-ktx:1.10.1")
    implementation("androidx.core:core-ktx:1.16.0")
    implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.9.0")
    implementation("androidx.camera:camera-core:1.6.1")
    implementation("androidx.camera:camera-camera2:1.6.1")
    implementation("androidx.camera:camera-lifecycle:1.6.1")
    implementation("androidx.camera:camera-view:1.6.1")
    implementation("com.google.zxing:core:3.5.3")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.10.1")
    implementation("com.squareup.okhttp3:okhttp:5.4.0")
    testImplementation("junit:junit:4.13.2")
    androidTestImplementation("androidx.test.ext:junit:1.3.0")
    androidTestImplementation("androidx.test:runner:1.7.0")
    androidTestImplementation("androidx.test.uiautomator:uiautomator:2.4.0")
}

kotlin { compilerOptions { jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17) } }

val verifyReleaseSigning by tasks.registering { doLast { check(hasReleaseSigning && releaseStoreFile?.isFile == true) { "Configure Clara Android release signing before packaging a release." } } }
tasks.matching { it.name == "packageRelease" || it.name == "packageReleaseBundle" }.configureEach { dependsOn(verifyReleaseSigning) }
