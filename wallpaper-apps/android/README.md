# procinsh live wallpaper for Android

The wallpaper plays the existing Space Tour Mode while the Android home screen is visible. It opens a new tour when the home screen becomes visible again.

## Build

Use JDK 17–25 and install Android SDK Platform 36 and Build Tools 36.0.0. With `ANDROID_HOME` set, run from this directory:

```sh
./gradlew :app:assembleDebug :app:lintDebug
adb install -r app/build/outputs/apk/debug/app-debug.apk
```

## Set up

1. On Android 12 or newer, open the procinsh Space URL in a browser to verify connectivity. Connect the phone to Tailscale if the server is on your tailnet.
2. Open **procinsh Wallpaper**, enter the Space HTTPS URL, and tap **Save and preview**.
3. In the Android wallpaper picker, apply the wallpaper to the home screen.

The server must support starting Tour Mode with the `tour=1` query parameter. The phone needs an Android System WebView that can render WebGL2.

## Verify on a device

- In the wallpaper preview and on the home screen, watch the camera move through multiple shots and confirm the Space controls are hidden.
- Generate activity on the procinsh server and verify the scene changes while the wallpaper is visible.
- Open another app or turn the screen off, then return to the home screen. The tour should start again. Disconnect Tailscale when it is required, reopen the home screen, and check that the wallpaper recovers after reconnecting.
