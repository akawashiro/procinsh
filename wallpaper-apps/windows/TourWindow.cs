using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace ProcinshWallpaper;

sealed class TourWindow : Form
{
    private static readonly Color Background = Color.FromArgb(3, 9, 14);
    private static readonly string WallpaperStyle = ReadWallpaperStyle();
    private readonly DesktopHost host;
    private readonly Uri source;
    private readonly Uri tour;
    private readonly WebView2 browser;
    private readonly Label status;
    private readonly System.Windows.Forms.Timer retry = new() { Interval = 5000 };
    private nint window;
    private ulong navigationId;

    public TourWindow(Uri source, DesktopHost host)
    {
        this.source = source;
        this.host = host;
        tour = WithTour(source);
        FormBorderStyle = FormBorderStyle.None;
        ShowInTaskbar = false;
        BackColor = Background;
        browser = new WebView2 { Dock = DockStyle.Fill, DefaultBackgroundColor = Background };
        status = new Label
        {
            Dock = DockStyle.Fill,
            TextAlign = ContentAlignment.MiddleCenter,
            ForeColor = Color.White,
            BackColor = Background,
        };
        Controls.Add(browser);
        Controls.Add(status);
        status.BringToFront();
        retry.Tick += (_, _) => Navigate();
    }

    protected override bool ShowWithoutActivation => true;
    protected override CreateParams CreateParams
    {
        get
        {
            var parameters = base.CreateParams;
            const int nonInteractive = 0x08000000 | 0x00000080 | 0x00000020;
            parameters.ExStyle |= nonInteractive;
            if (host?.Raised == true) parameters.ExStyle |= DesktopHost.Layered;
            return parameters;
        }
    }

    public bool Start()
    {
        window = Handle;
        if (!host.Attach(window)) return false;
        Show();
        if (!Arrange()) return false;
        _ = InitializeBrowser();
        return true;
    }

    public bool Arrange() => !IsDisposed && IsHandleCreated && host.Arrange(window);

    private async Task InitializeBrowser()
    {
        SetStatus("Connecting to procinsh…");
        try
        {
            var environment = await CoreWebView2Environment.CreateAsync(userDataFolder:
                Path.Combine(WallpaperApp.DataDirectory, "WebView2"));
            if (IsDisposed) return;
            await browser.EnsureCoreWebView2Async(environment);
        }
        catch (Exception error)
        {
            if (!IsDisposed) SetStatus("Could not start Microsoft Edge WebView2. " + error.Message);
            return;
        }
        if (IsDisposed) return;
        var core = browser.CoreWebView2;
        core.Settings.AreDefaultContextMenusEnabled = false;
        core.Settings.AreDevToolsEnabled = false;
        core.Settings.AreBrowserAcceleratorKeysEnabled = false;
        core.Settings.IsWebMessageEnabled = false;
        core.IsMuted = true;
        core.NewWindowRequested += (_, args) => args.Handled = true;
        core.PermissionRequested += (_, args) => args.State = CoreWebView2PermissionState.Deny;
        core.DownloadStarting += (_, args) => args.Cancel = true;
        core.NavigationStarting += (_, args) =>
        {
            navigationId = args.NavigationId;
            if (WallpaperApp.TryAddress(args.Uri, out var destination) &&
                destination.IdnHost == source.IdnHost && destination.Port == source.Port) return;
            args.Cancel = true;
        };
        core.NavigationCompleted += NavigationCompleted;
        Navigate();
    }

    private void Navigate()
    {
        retry.Stop();
        browser.CoreWebView2.Navigate(tour.AbsoluteUri);
    }

    private async void NavigationCompleted(object? sender, CoreWebView2NavigationCompletedEventArgs args)
    {
        if (IsDisposed || args.NavigationId != navigationId) return;
        if (!args.IsSuccess || args.HttpStatusCode >= 400)
        {
            SetStatus("Can't load procinsh. Check the HTTPS URL and your Tailscale connection.");
            retry.Start();
            return;
        }
        try
        {
            string result = await browser.ExecuteScriptAsync(WallpaperStyle);
            if (IsDisposed || args.NavigationId != navigationId) return;
            if (result == "true") status.Visible = false;
            else SetStatus("This URL did not load procinsh Space.");
        }
        catch (Exception error)
        {
            if (!IsDisposed && args.NavigationId == navigationId)
            {
                SetStatus("Could not render procinsh. " + error.Message);
                retry.Start();
            }
        }
    }

    private void SetStatus(string message)
    {
        status.Text = message;
        status.Visible = true;
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing) retry.Dispose();
        base.Dispose(disposing);
    }

    private static Uri WithTour(Uri source)
    {
        var builder = new UriBuilder(source);
        var parameters = source.Query.TrimStart('?').Split('&', StringSplitOptions.RemoveEmptyEntries);
        builder.Query = string.Join('&', parameters.Where(parameter =>
            Uri.UnescapeDataString(parameter.Split('=', 2)[0]) != "tour").Append("tour=1"));
        return builder.Uri;
    }

    private static string ReadWallpaperStyle()
    {
        using var script = typeof(TourWindow).Assembly.GetManifestResourceStream("wallpaper-style.js");
        using var reader = new StreamReader(script!);
        return reader.ReadToEnd();
    }
}
