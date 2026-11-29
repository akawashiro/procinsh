using System.Runtime.InteropServices;

namespace ProcinshWallpaper;

sealed class DesktopHost(nint parent, nint icons)
{
    private const int WindowStyle = -16;
    private const int ExtendedStyle = -20;
    private const int Child = 0x40000000;
    private const int Popup = unchecked((int)0x80000000);
    private const int NoRedirectionBitmap = 0x00200000;
    internal const int Layered = 0x00080000;
    internal bool Raised => icons != 0;

    public static DesktopHost? Find()
    {
        nint programManager = FindWindow("Progman", null);
        if (programManager == 0) return null;
        bool raised = (GetWindowLong(programManager, ExtendedStyle) & NoRedirectionBitmap) != 0;

        // Explorer's desktop split places the background below SHELLDLL_DefView.
        SendMessageTimeout(programManager, 0x052C, 0xD, 1, 0x0002, 1000, out _);
        if (raised)
        {
            nint iconWindow = FindWindowEx(programManager, 0, "SHELLDLL_DefView", null);
            nint worker = FindWindowEx(programManager, 0, "WorkerW", null);
            return iconWindow != 0 && worker != 0 ? new(programManager, iconWindow) : null;
        }

        nint background = 0;
        EnumWindows((window, _) =>
        {
            if (FindWindowEx(window, 0, "SHELLDLL_DefView", null) == 0) return true;
            background = FindWindowEx(0, window, "WorkerW", null);
            return background == 0;
        }, 0);
        return background == 0 ? null : new(background, 0);
    }

    public bool Attach(nint window)
    {
        int style = GetWindowLong(window, WindowStyle);
        SetWindowLong(window, WindowStyle, (style & ~Popup) | Child);
        if (Raised && !SetLayeredWindowAttributes(window, 0, 255, 0x0002)) return false;
        SetParent(window, parent);
        return Arrange(window);
    }

    public bool Arrange(nint window)
    {
        if (!IsWindow(window) || !IsWindow(parent) || GetParent(window) != parent ||
            (Raised && !IsWindow(icons))) return false;

        var bounds = Screen.PrimaryScreen?.Bounds;
        if (bounds is null) return false;
        var topLeft = new Point { X = bounds.Value.X, Y = bounds.Value.Y };
        MapWindowPoints(0, parent, ref topLeft, 1);
        nint insertAfter = Raised ? icons : 1; // HWND_BOTTOM within the legacy WorkerW.
        return SetWindowPos(window, insertAfter, topLeft.X, topLeft.Y,
            bounds.Value.Width, bounds.Value.Height, 0x0010);
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Point { public int X; public int Y; }

    private delegate bool EnumWindow(nint window, nint data);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern nint FindWindow(string className, string? title);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern nint FindWindowEx(nint parent, nint after, string className, string? title);

    [DllImport("user32.dll")]
    private static extern bool EnumWindows(EnumWindow callback, nint data);

    [DllImport("user32.dll", EntryPoint = "GetWindowLongW")]
    private static extern int GetWindowLong(nint window, int index);

    [DllImport("user32.dll", EntryPoint = "SetWindowLongW")]
    private static extern int SetWindowLong(nint window, int index, int value);

    [DllImport("user32.dll", EntryPoint = "SendMessageTimeoutW")]
    private static extern nint SendMessageTimeout(
        nint window, uint message, nint wparam, nint lparam, uint flags, uint timeout, out nint result);

    [DllImport("user32.dll")]
    private static extern bool SetLayeredWindowAttributes(nint window, uint key, byte alpha, uint flags);

    [DllImport("user32.dll")]
    private static extern nint SetParent(nint child, nint parent);

    [DllImport("user32.dll")]
    private static extern nint GetParent(nint window);

    [DllImport("user32.dll")]
    private static extern bool IsWindow(nint window);

    [DllImport("user32.dll")]
    private static extern int MapWindowPoints(nint from, nint to, ref Point point, uint count);

    [DllImport("user32.dll")]
    private static extern bool SetWindowPos(nint window, nint after, int x, int y, int width, int height, uint flags);
}
