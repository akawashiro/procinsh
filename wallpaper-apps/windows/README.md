# procinsh live wallpaper for Windows

The Windows 11 app plays the live Space Tour Mode behind the icons on your primary display. It connects to the procinsh server directly.

1. If the server is on your tailnet, connect Windows to Tailscale and verify the Space URL opens in a browser.
2. Unzip the Windows x64 release and start `ProcinshWallpaper.exe` from the extracted folder. The app uses the Microsoft Edge WebView2 Runtime, which is included with Windows 11.
3. Enter the Space HTTPS URL and click **Save and start**. Use the **procinsh Wallpaper** icon in the notification area to change the URL, stop the wallpaper, or quit.

The app saves the URL for the next launch. Explorer changes can affect desktop integration. If the app cannot attach, it reports an error in the notification area and retries.

## Build from source

With the .NET 10 SDK, run from the repository root:

```sh
dotnet publish wallpaper-apps/windows/ProcinshWallpaper.csproj -c Release -r win-x64 --self-contained true -o wallpaper-apps/windows/dist/windows-x64
```

Keep the published files together when distributing the app.
