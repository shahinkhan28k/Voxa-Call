# Voxa Android (Android 7.0 – Android 15+)

- **Package ID**: `com.claro.app`
- **Supported Android Versions**: Android 7.0 (`minSdk = 24`) through Android 15+ (`targetSdk = 35`, `compileSdk = 35`)
- **Live Web App URL**: `https://ais-pre-s2zlsnnzn6n5ykv4mhd2yh-533598165391.asia-southeast1.run.app`
- **Firebase Project**: `ai-studio-applet-webapp-913d5`

## Automated Server Build (`.apk` & Play Store `.aab`)

Whenever the website is built (`npm run build`) or updated via the Admin console on a host with JDK 17 + Android SDK 35 + Gradle:
- `scripts/build-android.mjs` automatically increments `versionCode` in `version.properties`, signs both release artifacts with the persistent upload keystore in `.data/`, and writes:
  - `android-releases/voxa-release.apk` (installable universal APK for Android 7.0 – 15+)
  - `android-releases/voxa-release.aab` (Google Play Console App Bundle)
  - `android-releases/build-info.json`
- Because `MainActivity.kt` loads the live HTTPS app URL directly with no-cache HTML delivery, any website updates also appear immediately inside installed Android apps without requiring users to reinstall.
