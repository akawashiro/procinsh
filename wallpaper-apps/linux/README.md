# procinsh live wallpaper for KDE Plasma 6

The Plasma wallpaper plugin plays the live Space Tour Mode using Qt WebEngine with WebGL2. It connects to your procinsh server directly.

On Ubuntu 26.04 with KDE Plasma 6, install the dependencies and the plugin ZIP:

```sh
sudo apt install kpackagetool6 qml6-module-qtwebengine
kpackagetool6 --type Plasma/Wallpaper --install procinsh-wallpaper-plasma6.zip
```

If the server is on your tailnet, connect Ubuntu to Tailscale first. Right-click the desktop, open **Configure Desktop and Wallpaper**, select **procinsh Wallpaper**, enter the Space HTTPS URL, and select **Apply**.

Use `--upgrade` in place of `--install` to update the plugin. To remove it, select another wallpaper first and then run `kpackagetool6 --type Plasma/Wallpaper --remove com.akawashiro.procinsh.wallpaper`.

## Build from source

With `zip` installed, run `wallpaper-apps/linux/package.sh` from the repository root. The result is written to `wallpaper-apps/linux/dist/procinsh-wallpaper-plasma6.zip`.
