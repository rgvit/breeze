# RGV IT Breeze Android

RGV IT Breeze is built from LanternOps/Breeze `v0.131.0` under the repository's AGPL license. Keep the corresponding source revision available to APK recipients and retain the upstream license and notices.

The Android app ID is `net.rgvit.breeze` and the URL scheme is `rgvitbreeze`. The included server picker preselects the HTTPS origin set at build time and still accepts a custom server. The app uses native Firebase Cloud Messaging for Android. The same FCM project must supply the Android app config and the API sender credential.

## Build a standalone APK

- Use the repository's supported Node version with pnpm `10.34.5`, JDK 17, and Android SDK 36. Expo `57.x` and React Native `0.86.3` are installed from the lockfile. The generated project uses Gradle `9.3.1`, Build Tools `36.0.0`, NDK `27.1.12297006`, and Android CMake `3.22.1`. On Windows, set `npm_config_script_shell` to Git Bash if the root `prepare` script fails in `cmd.exe`.
- Run `pnpm --filter 'breeze-mobile...' install --frozen-lockfile` from the repository root.
- Set `EXPO_PUBLIC_API_URL` to the production Breeze HTTPS origin. Set `BREEZE_ANDROID_GOOGLE_SERVICES_FILE` to the absolute path of the matching Android `google-services.json` kept outside the repository. Expo copies this file into its ignored native build directory. Expo should not receive the Firebase Admin SDK service account.
- For the private release set `BREEZE_MOBILE_RELEASE=1`, `BREEZE_MOBILE_ALLOW_NO_SENTRY=1`, `EXPO_PUBLIC_RGVIT_TELEMETRY=0`, `SENTRY_DISABLE_AUTO_UPLOAD=true`, and `EXPO_NO_TELEMETRY=1`. Leave the Sentry DSN and PostHog key and host unset. The fork has no upstream Sentry upload plugin. Runtime reporting requires a deliberate telemetry opt-in with project configuration.
- Run `pnpm --filter breeze-mobile exec expo prebuild --platform android --no-install`. Regenerate with `--clean` if changing the native Expo configuration. Clear `BREEZE_ANDROID_GOOGLE_SERVICES_FILE` after prebuild so Expo's embedded app configuration omits the workstation path. Gradle uses the copy in the generated native project.
- From `apps/mobile/android`, set the upstream Gradle release signing properties through `ORG_GRADLE_PROJECT_BREEZE_UPLOAD_STORE_FILE`, `ORG_GRADLE_PROJECT_BREEZE_UPLOAD_STORE_PASSWORD`, `ORG_GRADLE_PROJECT_BREEZE_UPLOAD_KEY_ALIAS`, and `ORG_GRADLE_PROJECT_BREEZE_UPLOAD_KEY_PASSWORD`. Use the permanent release key and inject its password from protected storage for the build process. Keep the keystore and its backup outside the checkout. An off-machine backup needs a recovery copy of the password because a Windows CurrentUser DPAPI export is tied to its Windows profile.
- Run `gradlew.bat :app:assembleRelease --no-daemon -PreactNativeArchitectures=arm64-v8a` for ARM64 Android. The APK is generated under `app/build/outputs/apk/release`. Run `apksigner verify --print-certs` and compare its SHA-256 with the permanent signing certificate before distributing. Upstream Gradle falls back to debug signing if signing properties are absent.
- Use `aapt2 dump badging`, `aapt2 dump xmltree --file AndroidManifest.xml`, and `aapt2 dump resources` to check the final app ID, variant, scheme, permissions, and FCM resource values. Check the resource output privately. It includes Android Firebase client identifiers.

### Windows path lengths

For a deeply nested checkout, set `npm_config_virtual_store_dir_max_length=40` and give the frozen pnpm install `--virtual-store-dir <short-absolute-directory>` to keep the physical dependency paths short. A mapped drive can still lead Gradle and Node to resolve different roots. If AGP cannot launch `prefab_command.bat` or Ninja reports a path beyond 260 characters, use the build-path init script from the generated `apps/mobile/android` directory. Set `$nativeBuildRoot` to a short absolute directory outside `android`.

```powershell
.\gradlew.bat :app:assembleRelease --no-daemon -PreactNativeArchitectures=arm64-v8a `
  --init-script ..\scripts\windows-gradle-paths.gradle `
  "-Drgvit.androidProject=$($PWD.Path)" "-Drgvit.nativeBuildRoot=$nativeBuildRoot"
```

The APK remains in the app's usual `app/build/outputs/apk/release` directory. CMake staging is generated under `$nativeBuildRoot`.

If the Ninja bundled with Android CMake still rejects long generated JNI source paths, use Ninja `1.13.2` from its official Windows release in an isolated Android SDK. Keep a copy of the original `cmake/3.22.1/bin/ninja.exe` before replacing it. Windows long-path support must be enabled for Ninja to open those files.

### Hosted build with local signing

To keep the signing key off a hosted runner, use the same toolchain and release environment for prebuild, then remove the `signingConfig` assignment from the generated release build type only. Run `:app:assembleRelease` for `arm64-v8a`. The generated `app-release-unsigned.apk` should fail `apksigner verify` until it is signed locally. The successful hosted build used JDK 17, two Gradle workers, a 3 GiB Java heap, and a 1.5 GiB Metaspace limit. The default Metaspace limit was too low for the in-process Kotlin compiler and Android lint on that runner.

Transfer the unsigned APK through private storage and compare its SHA-256 against the runner's output. Apply `zipalign -P 16 4`, sign with `apksigner` and the permanent release key, and verify both the signature and alignment. Pass the keystore password through protected process input. The signing key and Firebase Admin SDK credential stay on the local machine during this build path.

## Server-side push review

Stock v0.131.0 reads `FIREBASE_SERVICE_ACCOUNT` in the API process and accepts raw JSON or one-line base64 JSON. Its default Compose file does not map that setting into `api`. The API uses one Android Firebase sender. The existing iOS APNs settings are independent. Android registration tokens from a different Firebase sender project cannot receive messages from the RGV IT sender.

With production approval, back up the active Compose files and any environment files with restricted permissions. Add a Compose override to the original ordered file set that supplies only the API's Firebase environment value from a protected server-side source. Keep the original project name, profiles, files, image, and unrelated environment settings. Validate the merged Compose configuration privately. Recreate only `api` with `up -d --no-deps --no-build --pull never api`, confirm `/health` and `/ready`, and report only whether the API has a usable sender. Retain the original file set for an API-only rollback if health or push regress. Restrict the secret to authorized server operators and avoid printing Docker inspect or rendered Compose output containing environment values.

## Device verification and attestation

Install beside the official app. Confirm first-run server selection, login and MFA, biometric lock and unlock, core device, alert, ticket and AI screens, and push registration in Settings. Use the built-in `/account/test-approval` page to create a self-addressed no-op approval. Check a foreground delivery, background delivery, a locked-screen delivery, and tapping the notification after the app process has been reclaimed. Compare the request shown with the notification, including when more than one request is pending. Decide only the no-op test request and verify its result in the web UI.

The upstream native module still requests Android hardware-backed keys. The v0.131.0 server verifier expects `com.breeze.rmm`, so a custom signed `net.rgvit.breeze` client cannot currently qualify for its hardware-attested approval tier. A reviewed server change should recognize the package and its release signing certificate together, with the existing certificate chain, hardware security level, challenge, key binding and boot checks. The optional Play Integrity path is separate. Its Android client currently omits the required Cloud project number, and the server accepts an evaluated verdict only with Google Play recognizing the app and the device meeting integrity requirements. A privately sideloaded APK cannot be assumed to receive that verdict. Keep production policy intact and verify any future attestation changes on a configured test server first.

## Integrated Android remote viewer (1.1.0 development)

The custom Android-only Expo view owns a WebView at a reserved local HTTPS
origin and serves only bundled HTML/JS/CSS. Never load a remote page into this
view. No JavaScript interface, user credentials, arbitrary HTTP bridge, or
file/content access is exposed. Native core requests create the desktop session
and renew its authorization lease; a scoped single-session token is held only in
native memory. The production API and endpoint agent retain permission, consent,
relay-only isolation, clipboard and session audit enforcement.

`breeze-mobile` has a build-only workspace dependency on `@breeze/viewer`, so
the frozen mobile dependency install also provisions the viewer build tools.
The Android library's `generateViewerAssets` Gradle task regenerates the web
assets from maintained viewer source into the module build directory before
assembly. To check the bundle independently:
`pnpm --filter @breeze/viewer build:mobile`. Do not put recovered minified APK
assets, keystores, or generated build assets into Git. The original sign-in,
notifications, and approvals still use the existing package/signing key.

### First physical-device acceptance (required before production use)

- Verify release ID `net.rgvit.breeze`, versionCode 4 (must exceed the **actually
  installed** version), permanent signing certificate, successful upgrade,
  saved server/biometrics, notifications and a no-op approval.
- Unfold Fold, rotate viewer, connect to a non-client test Windows device over
  Wi-Fi and cellular. Verify H.264 WebRTC video, explicit enable control, tap,
  drag, keyboard/IME text and *manual text* clipboard. Monitor list and switching
  must work in compact fullscreen. Verify two differently sized monitors and
  two same-size monitors, repeated/sparse IDs, user consent denial, invalid TURN
  configuration, disconnect, rotation, and screen-lock/background/logout.
- After a monitor switch the user must enable control again once a fresh frame
  is decoded. The current agent protocol does not tag frames with a display ID;
  there is no true simultaneous All Monitors view. Compatibility WebSocket/VNC
  fallback is intentionally not offered in this first Android integration.
- Test file listing/drives, folder creation, upload (up to 4 MB) and
  download/share (up to 1 MB) on the same test machine. Files screen supports
  text names and deliberate upload confirmation; general move/copy/delete,
  image clipboard and large/chunked file transfers are not part of this build.
- No server deployment is required for the existing APIs, but verify production
  compatibility with the deployed server/agent versions before using real client
  devices. A blocked or revoked session must terminate; confirm history and audit.

### v1.1.1 touch control and Chrome handoff

- Verify trackpad mode: relative cursor movement, single and double taps,
  stationary long press (right click on lift), drag mode, direct touch,
  pinch-to-zoom around midpoint and two-finger pan. No click must be emitted
  from a pinch, cancelled gesture or monitor transition. Test control disabled,
  reconnect, monitor changes and foreground loss; test portrait and unfolded.
- On breeze.rgvit.net in Android Chrome, Connect Desktop opens the installed
  app for the selected device. The URL contains only a device UUID, never
  credentials, session codes or a server override. It does not create a
  browser remote session. A fresh native Connect tap is still required.
- Test cold start, warm app, expired/malformed links, pending approval, lock,
  signed out and inaccessible device. Check desktop-browser and VNC/RDS/third-
  party launch flows remain unchanged. Install APK before web deployment.
