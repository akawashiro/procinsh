using Microsoft.Web.WebView2.Core;
using System.Diagnostics.CodeAnalysis;

namespace ProcinshWallpaper;

static class Program
{
    [STAThread]
    static void Main()
    {
        using var instance = new Mutex(true, @"Local\ProcinshWallpaper", out bool firstInstance);
        if (!firstInstance)
        {
            MessageBox.Show("procinsh Wallpaper is already running. Open it from the notification area.",
                "procinsh Wallpaper");
            return;
        }
        Application.SetHighDpiMode(HighDpiMode.PerMonitorV2);
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        using var app = new WallpaperApp();
        Application.Run(app);
    }
}

sealed class WallpaperApp : ApplicationContext
{
    internal static readonly string DataDirectory = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
        "procinsh", "Wallpaper");
    private static readonly string ConfigPath = Path.Combine(DataDirectory, "server-url.txt");
    private readonly NotifyIcon icon;
    private readonly System.Windows.Forms.Timer timer = new() { Interval = 3000 };
    private TourWindow? wallpaper;
    private Uri? source;
    private bool running;
    private bool shellErrorReported;

    public WallpaperApp()
    {
        var menu = new ContextMenuStrip();
        menu.Items.Add("Settings…", null, (_, _) => Configure());
        menu.Items.Add("Start", null, (_, _) => StartWallpaper());
        menu.Items.Add("Stop", null, (_, _) => StopWallpaper());
        menu.Items.Add("Exit", null, (_, _) => ExitThread());
        icon = new NotifyIcon
        {
            Text = "procinsh Wallpaper",
            Icon = SystemIcons.Application,
            ContextMenuStrip = menu,
            Visible = true,
        };
        icon.DoubleClick += (_, _) => Configure();
        timer.Tick += (_, _) => MaintainWallpaper();
        timer.Start();

        try
        {
            if (File.Exists(ConfigPath)) TryAddress(File.ReadAllText(ConfigPath), out source);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            Report(error.Message);
        }
        Application.Idle += StartOnFirstIdle;
    }

    private void StartOnFirstIdle(object? sender, EventArgs args)
    {
        Application.Idle -= StartOnFirstIdle;
        if (source is null) Configure();
        else StartWallpaper();
    }

    private void Configure()
    {
        using var dialog = new Form
        {
            Text = "procinsh Wallpaper",
            StartPosition = FormStartPosition.CenterScreen,
            ClientSize = new Size(480, 110),
            FormBorderStyle = FormBorderStyle.FixedDialog,
            MinimizeBox = false,
            MaximizeBox = false,
            AutoScaleMode = AutoScaleMode.Dpi,
        };
        var label = new Label { Text = "procinsh Space HTTPS URL", AutoSize = true, Location = new(12, 10) };
        var address = new TextBox
        {
            Text = source?.AbsoluteUri ?? "",
            PlaceholderText = "https://host.example:9090/",
            Location = new(12, 32),
            Width = 456,
        };
        var save = new Button { Text = "Save and start", AutoSize = true, Location = new(12, 69) };
        save.Click += (_, _) =>
        {
            if (!TryAddress(address.Text, out var validated))
            {
                MessageBox.Show(dialog, "Enter a valid HTTPS URL without credentials.",
                    "procinsh Wallpaper");
                return;
            }
            try
            {
                Directory.CreateDirectory(DataDirectory);
                File.WriteAllText(ConfigPath + ".tmp", validated.AbsoluteUri);
                File.Move(ConfigPath + ".tmp", ConfigPath, overwrite: true);
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException)
            {
                MessageBox.Show(dialog, error.Message, "Could not save the server URL");
                return;
            }
            StopWallpaper();
            source = validated;
            shellErrorReported = false;
            dialog.DialogResult = DialogResult.OK;
        };
        dialog.Controls.AddRange([label, address, save]);
        dialog.AcceptButton = save;
        if (dialog.ShowDialog() == DialogResult.OK) StartWallpaper();
    }

    private void StartWallpaper()
    {
        if (source is null)
        {
            Configure();
            return;
        }
        try
        {
            CoreWebView2Environment.GetAvailableBrowserVersionString();
        }
        catch (WebView2RuntimeNotFoundException)
        {
            Report("Install the Microsoft Edge WebView2 Runtime and choose Start again.");
            return;
        }
        running = true;
        MaintainWallpaper();
    }

    private void MaintainWallpaper()
    {
        if (!running || source is null) return;
        if (wallpaper?.Arrange() == true) return;
        wallpaper?.Dispose();
        wallpaper = null;

        var host = DesktopHost.Find();
        if (host is not null)
        {
            var window = new TourWindow(source, host);
            if (window.Start())
            {
                wallpaper = window;
                shellErrorReported = false;
                return;
            }
            window.Dispose();
        }
        if (shellErrorReported) return;
        shellErrorReported = true;
        Report("Could not attach the wallpaper to Windows Explorer. Retrying…");
    }

    private void Report(string message) =>
        icon.ShowBalloonTip(4000, "procinsh Wallpaper", message, ToolTipIcon.Warning);

    private void StopWallpaper()
    {
        running = false;
        wallpaper?.Dispose();
        wallpaper = null;
    }

    protected override void ExitThreadCore()
    {
        timer.Stop();
        StopWallpaper();
        icon.Visible = false;
        base.ExitThreadCore();
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            timer.Dispose();
            icon.ContextMenuStrip?.Dispose();
            icon.Dispose();
        }
        base.Dispose(disposing);
    }

    internal static bool TryAddress(string input, [NotNullWhen(true)] out Uri? address)
    {
        if (Uri.TryCreate(input.Trim(), UriKind.Absolute, out var parsed) &&
            parsed.Scheme == Uri.UriSchemeHttps && !string.IsNullOrEmpty(parsed.Host) &&
            parsed.UserInfo.Length == 0)
        {
            address = parsed;
            return true;
        }
        address = null;
        return false;
    }
}
