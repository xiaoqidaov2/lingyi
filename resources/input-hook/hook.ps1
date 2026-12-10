<#
.SYNOPSIS
  灵弈人工录制：只读低级输入钩子（Windows PowerShell 5.1 + 内联 C#）。

.DESCRIPTION
  安装 WH_KEYBOARD_LL / WH_MOUSE_LL，把目标窗口在前台时的键鼠事件写成 JSONL。
  本脚本只观察：不注入输入、不读写目标进程内存、不修改目标窗口。

  每个事件一行（字段顺序固定，便于人读）：

    {"t":"start","hwnd":"0x...","pid":123,"client":{"x":..,"y":..,"w":..,"h":..},"dpi":96,"at":"..."}
    {"t":"focus","focused":true,"at":"..."}
    {"t":"mouse","button":"left","down":true,"x":0.423100,"y":0.551200,"cx":812,"cy":430,
     "sx":812,"sy":430,"injected":false,"at":"...","elapsedMs":1234}
    {"t":"key","vk":65,"scan":30,"down":true,"extended":false,"injected":false,"at":"...","elapsedMs":1250}
    {"t":"stop","reason":"hotkey|stop_file|parent_gone|window_lost","dropped":0,"at":"..."}
    {"t":"error","message":"...","at":"..."}

  `x`/`y` 是目标窗口客户区内的 0–1 归一化坐标；`cx`/`cy` 是客户区物理像素；
  `sx`/`sy` 是屏幕物理像素（诊断用）。`elapsedMs` 从钩子启动开始单调递增。

  停止条件（任一）：
    * Ctrl+Alt+F12（该组合被吞掉，不会送到目标窗口）；
    * `-StopFile` 指定的文件出现；
    * `-ParentPid` 指定的父进程退出；
    * 目标窗口被销毁。

.PARAMETER Pid
  目标进程 PID（别名，脚本内变量为 $TargetPid，因为 $PID 是 PowerShell 只读自动变量）。

.PARAMETER Hwnd
  目标窗口句柄（十进制或 0x 十六进制）。省略时按 PID 找面积最大的可见顶层窗口。

.PARAMETER Out
  输出 JSONL 路径。文件以共享读写打开，父进程可同时读取。

.PARAMETER ParentPid
  父进程 PID；父进程消失时停止。

.PARAMETER StopFile
  停止文件路径；文件出现时停止。

.OUTPUTS
  退出码：0 正常停止，2 参数/平台错误，3 钩子安装失败。
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][Alias('Pid')][int]$TargetPid,
  [Parameter(Mandatory = $true)][string]$Out,
  [long]$Hwnd = 0,
  [int]$ParentPid = 0,
  [string]$StopFile = ''
)

$ErrorActionPreference = 'Stop'

if (-not $IsWindows -and $PSVersionTable.PSVersion.Major -lt 6) {
  # Windows PowerShell 5.1 没有 $IsWindows；到达这里只可能是非 Windows 主机。
}
if ([System.Environment]::OSVersion.Platform -ne [System.PlatformID]::Win32NT) {
  [Console]::Error.WriteLine('input hook is Windows-only')
  exit 2
}

$outFull = [System.IO.Path]::GetFullPath($Out)
$stopFull = ''
if ($StopFile.Length -gt 0) { $stopFull = [System.IO.Path]::GetFullPath($StopFile) }
$outDir = [System.IO.Path]::GetDirectoryName($outFull)
if ($outDir -and -not (Test-Path -LiteralPath $outDir)) {
  [void][System.IO.Directory]::CreateDirectory($outDir)
}

$source = @'
using System;
using System.Collections.Concurrent;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class LingyiInputHook
{
    private const int WH_KEYBOARD_LL = 13;
    private const int WH_MOUSE_LL = 14;
    private const int WM_QUIT = 0x0012;
    private const int WM_KEYDOWN = 0x0100;
    private const int WM_KEYUP = 0x0101;
    private const int WM_SYSKEYDOWN = 0x0104;
    private const int WM_SYSKEYUP = 0x0105;
    private const int WM_LBUTTONDOWN = 0x0201;
    private const int WM_LBUTTONUP = 0x0202;
    private const int WM_RBUTTONDOWN = 0x0204;
    private const int WM_RBUTTONUP = 0x0205;
    private const int WM_MBUTTONDOWN = 0x0207;
    private const int WM_MBUTTONUP = 0x0208;
    private const uint GA_ROOT = 2;
    private const int VK_F12 = 0x7B;
    private const int VK_CONTROL = 0x11;
    private const int VK_MENU = 0x12;
    private const int LLKHF_EXTENDED = 0x01;
    private const int LLKHF_INJECTED = 0x10;
    private const int LLMHF_INJECTED = 0x01;

    private delegate IntPtr HookProc(int nCode, IntPtr wParam, IntPtr lParam);
    private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [StructLayout(LayoutKind.Sequential)]
    private struct POINT { public int X; public int Y; }

    [StructLayout(LayoutKind.Sequential)]
    private struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

    [StructLayout(LayoutKind.Sequential)]
    private struct MSLLHOOKSTRUCT
    {
        public POINT pt;
        public uint mouseData;
        public uint flags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct KBDLLHOOKSTRUCT
    {
        public uint vkCode;
        public uint scanCode;
        public uint flags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MSG
    {
        public IntPtr hwnd;
        public uint message;
        public IntPtr wParam;
        public IntPtr lParam;
        public uint time;
        public POINT pt;
    }

    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr SetWindowsHookEx(int idHook, HookProc lpfn, IntPtr hMod, uint dwThreadId);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool UnhookWindowsHookEx(IntPtr hhk);

    [DllImport("user32.dll")]
    private static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);

    [DllImport("kernel32.dll", CharSet = CharSet.Auto)]
    private static extern IntPtr GetModuleHandle(string lpModuleName);

    [DllImport("user32.dll")]
    private static extern int GetMessage(out MSG lpMsg, IntPtr hWnd, uint wMsgFilterMin, uint wMsgFilterMax);

    [DllImport("user32.dll")]
    private static extern bool TranslateMessage(ref MSG lpMsg);

    [DllImport("user32.dll")]
    private static extern IntPtr DispatchMessage(ref MSG lpMsg);

    [DllImport("user32.dll")]
    private static extern bool PostThreadMessage(uint idThread, uint msg, IntPtr wParam, IntPtr lParam);

    [DllImport("kernel32.dll")]
    private static extern uint GetCurrentThreadId();

    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    private static extern IntPtr GetAncestor(IntPtr hwnd, uint gaFlags);

    [DllImport("user32.dll")]
    private static extern bool GetClientRect(IntPtr hWnd, out RECT lpRect);

    [DllImport("user32.dll")]
    private static extern bool ClientToScreen(IntPtr hWnd, ref POINT lpPoint);

    [DllImport("user32.dll")]
    private static extern bool ScreenToClient(IntPtr hWnd, ref POINT lpPoint);

    [DllImport("user32.dll")]
    private static extern bool IsWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern short GetAsyncKeyState(int vKey);

    [DllImport("user32.dll")]
    private static extern bool SetProcessDPIAware();

    [DllImport("user32.dll")]
    private static extern IntPtr SetProcessDpiAwarenessContext(IntPtr value);

    [DllImport("user32.dll")]
    private static extern uint GetDpiForWindow(IntPtr hwnd);

    [DllImport("user32.dll")]
    private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);

    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr hWnd);

    private static IntPtr targetWindow = IntPtr.Zero;
    private static IntPtr targetRoot = IntPtr.Zero;
    private static int targetPid;
    private static string stopFilePath = "";
    private static int parentPid;
    private static string outPath = "";
    private static IntPtr keyboardHook = IntPtr.Zero;
    private static IntPtr mouseHook = IntPtr.Zero;
    private static HookProc keyboardProc;
    private static HookProc mouseProc;
    private static EnumWindowsProc enumProc;
    private static readonly ConcurrentQueue<string> queue = new ConcurrentQueue<string>();
    private static readonly ManualResetEvent writerDone = new ManualResetEvent(false);
    private static volatile bool running = true;
    private static readonly Stopwatch clock = Stopwatch.StartNew();
    private static bool lastFocused;
    private static uint mainThreadId;
    private static long dropped;

    public static int Run(int pid, long hwnd, string output, string stopFile, int parent)
    {
        targetPid = pid;
        outPath = output;
        stopFilePath = stopFile == null ? "" : stopFile;
        parentPid = parent;
        TryEnableDpiAwareness();

        targetWindow = new IntPtr(hwnd);
        if (targetWindow == IntPtr.Zero)
        {
            targetWindow = FindWindowForPid(pid);
        }
        if (targetWindow == IntPtr.Zero)
        {
            Console.Error.WriteLine("no top-level window for pid " + pid.ToString(CultureInfo.InvariantCulture));
            return 3;
        }
        targetRoot = GetAncestor(targetWindow, GA_ROOT);
        if (targetRoot == IntPtr.Zero)
        {
            targetRoot = targetWindow;
        }

        mainThreadId = GetCurrentThreadId();
        keyboardProc = KeyboardCallback;
        mouseProc = MouseCallback;
        IntPtr module = GetModuleHandle(null);
        keyboardHook = SetWindowsHookEx(WH_KEYBOARD_LL, keyboardProc, module, 0);
        mouseHook = SetWindowsHookEx(WH_MOUSE_LL, mouseProc, module, 0);
        if (keyboardHook == IntPtr.Zero || mouseHook == IntPtr.Zero)
        {
            int error = Marshal.GetLastWin32Error();
            if (keyboardHook != IntPtr.Zero) UnhookWindowsHookEx(keyboardHook);
            if (mouseHook != IntPtr.Zero) UnhookWindowsHookEx(mouseHook);
            Console.Error.WriteLine("SetWindowsHookEx failed with error " + error.ToString(CultureInfo.InvariantCulture));
            return 3;
        }

        Thread writer = new Thread(WriterLoop);
        writer.IsBackground = true;
        writer.Start();
        Thread watcher = new Thread(WatchLoop);
        watcher.IsBackground = true;
        watcher.Start();

        RECT rect;
        POINT origin = new POINT();
        int width = 0;
        int height = 0;
        if (GetClientRect(targetRoot, out rect) && ClientToScreen(targetRoot, ref origin))
        {
            width = rect.Right - rect.Left;
            height = rect.Bottom - rect.Top;
        }
        Enqueue(StartLine(width, height, origin.X, origin.Y));
        // 立刻报告当前前台状态：录制器要等目标窗口到前台再截初始帧。
        TrackFocus();

        MSG message;
        int result;
        while ((result = GetMessage(out message, IntPtr.Zero, 0, 0)) > 0)
        {
            TranslateMessage(ref message);
            DispatchMessage(ref message);
        }
        running = false;
        writerDone.Set();
        writer.Join(3000);
        UnhookWindowsHookEx(keyboardHook);
        UnhookWindowsHookEx(mouseHook);
        return 0;
    }

    private static IntPtr KeyboardCallback(int nCode, IntPtr wParam, IntPtr lParam)
    {
        if (nCode >= 0)
        {
            int message = (int)wParam;
            bool down = message == WM_KEYDOWN || message == WM_SYSKEYDOWN;
            bool up = message == WM_KEYUP || message == WM_SYSKEYUP;
            if (down || up)
            {
                KBDLLHOOKSTRUCT data = (KBDLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(KBDLLHOOKSTRUCT));
                int vk = (int)data.vkCode;
                bool injected = (data.flags & LLKHF_INJECTED) != 0;
                bool extended = (data.flags & LLKHF_EXTENDED) != 0;
                if (down && vk == VK_F12 && IsDown(VK_CONTROL) && IsDown(VK_MENU))
                {
                    RequestStop("hotkey");
                    return (IntPtr)1;
                }
                TrackFocus();
                if (lastFocused)
                {
                    Enqueue(KeyLine(vk, (int)data.scanCode, down, extended, injected));
                }
                else
                {
                    dropped++;
                }
            }
        }
        return CallNextHookEx(keyboardHook, nCode, wParam, lParam);
    }

    private static IntPtr MouseCallback(int nCode, IntPtr wParam, IntPtr lParam)
    {
        if (nCode >= 0)
        {
            int message = (int)wParam;
            string button = null;
            bool down = false;
            if (message == WM_LBUTTONDOWN) { button = "left"; down = true; }
            else if (message == WM_LBUTTONUP) { button = "left"; down = false; }
            else if (message == WM_RBUTTONDOWN) { button = "right"; down = true; }
            else if (message == WM_RBUTTONUP) { button = "right"; down = false; }
            else if (message == WM_MBUTTONDOWN) { button = "middle"; down = true; }
            else if (message == WM_MBUTTONUP) { button = "middle"; down = false; }

            if (button != null)
            {
                MSLLHOOKSTRUCT data = (MSLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(MSLLHOOKSTRUCT));
                bool injected = (data.flags & LLMHF_INJECTED) != 0;
                TrackFocus();
                if (!lastFocused)
                {
                    dropped++;
                }
                else
                {
                    int cx;
                    int cy;
                    int width;
                    int height;
                    if (TryClientPoint(data.pt.X, data.pt.Y, out cx, out cy, out width, out height))
                    {
                        Enqueue(MouseLine(button, down, data.pt.X, data.pt.Y, cx, cy, width, height, injected));
                    }
                    else
                    {
                        dropped++;
                    }
                }
            }
        }
        return CallNextHookEx(mouseHook, nCode, wParam, lParam);
    }

    private static bool TryClientPoint(int screenX, int screenY, out int cx, out int cy, out int width, out int height)
    {
        cx = 0;
        cy = 0;
        width = 0;
        height = 0;
        RECT rect;
        if (!GetClientRect(targetRoot, out rect)) return false;
        width = rect.Right - rect.Left;
        height = rect.Bottom - rect.Top;
        if (width <= 0 || height <= 0) return false;
        POINT point = new POINT();
        point.X = screenX;
        point.Y = screenY;
        if (!ScreenToClient(targetRoot, ref point)) return false;
        if (point.X < 0 || point.Y < 0 || point.X >= width || point.Y >= height) return false;
        cx = point.X;
        cy = point.Y;
        return true;
    }

    private static void TrackFocus()
    {
        bool focused = IsFocused();
        if (focused == lastFocused) return;
        lastFocused = focused;
        Enqueue(FocusLine(focused));
    }

    private static bool IsFocused()
    {
        IntPtr foreground = GetForegroundWindow();
        if (foreground == IntPtr.Zero) return false;
        IntPtr root = GetAncestor(foreground, GA_ROOT);
        if (root == IntPtr.Zero) root = foreground;
        return root == targetRoot;
    }

    private static bool IsDown(int vk)
    {
        return (GetAsyncKeyState(vk) & 0x8000) != 0;
    }

    private static void RequestStop(string reason)
    {
        if (!running) return;
        running = false;
        Enqueue(StopLine(reason));
        writerDone.Set();
        PostThreadMessage(mainThreadId, WM_QUIT, IntPtr.Zero, IntPtr.Zero);
    }

    private static void WatchLoop()
    {
        while (running)
        {
            Thread.Sleep(200);
            if (!running) return;
            // 前台切换没有输入事件也要报告：录制器靠 focus 行决定何时截初始帧。
            TrackFocus();
            if (stopFilePath.Length > 0 && File.Exists(stopFilePath))
            {
                RequestStop("stop_file");
                return;
            }
            if (parentPid > 0 && !ProcessExists(parentPid))
            {
                RequestStop("parent_gone");
                return;
            }
            if (targetRoot != IntPtr.Zero && !IsWindow(targetRoot))
            {
                RequestStop("window_lost");
                return;
            }
        }
    }

    private static bool ProcessExists(int pid)
    {
        try
        {
            Process.GetProcessById(pid);
            return true;
        }
        catch (ArgumentException)
        {
            return false;
        }
        catch (InvalidOperationException)
        {
            return false;
        }
    }

    private static void WriterLoop()
    {
        FileStream stream = new FileStream(outPath, FileMode.Create, FileAccess.Write, FileShare.ReadWrite);
        StreamWriter writer = new StreamWriter(stream, new UTF8Encoding(false));
        string line;
        while (true)
        {
            bool wrote = false;
            while (queue.TryDequeue(out line))
            {
                writer.Write(line);
                writer.Write("\n");
                wrote = true;
            }
            if (wrote) writer.Flush();
            if (writerDone.WaitOne(20) && queue.IsEmpty) break;
        }
        writer.Flush();
        writer.Dispose();
    }

    private static void Enqueue(string line)
    {
        queue.Enqueue(line);
    }

    private static string Now()
    {
        return DateTime.UtcNow.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture);
    }

    private static string Number(double value)
    {
        return value.ToString("F6", CultureInfo.InvariantCulture);
    }

    private static string StartLine(int width, int height, int originX, int originY)
    {
        uint dpi = 96;
        try
        {
            uint reported = GetDpiForWindow(targetRoot);
            if (reported > 0) dpi = reported;
        }
        catch (Exception)
        {
        }
        StringBuilder sb = new StringBuilder();
        sb.Append("{\"t\":\"start\"");
        sb.Append(",\"hwnd\":\"").Append(HwndHex(targetRoot)).Append("\"");
        sb.Append(",\"pid\":").Append(targetPid.ToString(CultureInfo.InvariantCulture));
        sb.Append(",\"client\":{\"x\":").Append(originX.ToString(CultureInfo.InvariantCulture));
        sb.Append(",\"y\":").Append(originY.ToString(CultureInfo.InvariantCulture));
        sb.Append(",\"w\":").Append(width.ToString(CultureInfo.InvariantCulture));
        sb.Append(",\"h\":").Append(height.ToString(CultureInfo.InvariantCulture)).Append("}");
        sb.Append(",\"dpi\":").Append(dpi.ToString(CultureInfo.InvariantCulture));
        sb.Append(",\"at\":\"").Append(Now()).Append("\"}");
        return sb.ToString();
    }

    private static string FocusLine(bool focused)
    {
        StringBuilder sb = new StringBuilder();
        sb.Append("{\"t\":\"focus\",\"focused\":").Append(focused ? "true" : "false");
        sb.Append(",\"at\":\"").Append(Now()).Append("\"}");
        return sb.ToString();
    }

    private static string MouseLine(string button, bool down, int screenX, int screenY, int cx, int cy, int width, int height, bool injected)
    {
        StringBuilder sb = new StringBuilder();
        sb.Append("{\"t\":\"mouse\",\"button\":\"").Append(button).Append("\"");
        sb.Append(",\"down\":").Append(down ? "true" : "false");
        sb.Append(",\"x\":").Append(Number((double)cx / (double)width));
        sb.Append(",\"y\":").Append(Number((double)cy / (double)height));
        sb.Append(",\"cx\":").Append(cx.ToString(CultureInfo.InvariantCulture));
        sb.Append(",\"cy\":").Append(cy.ToString(CultureInfo.InvariantCulture));
        sb.Append(",\"sx\":").Append(screenX.ToString(CultureInfo.InvariantCulture));
        sb.Append(",\"sy\":").Append(screenY.ToString(CultureInfo.InvariantCulture));
        sb.Append(",\"injected\":").Append(injected ? "true" : "false");
        sb.Append(",\"at\":\"").Append(Now()).Append("\"");
        sb.Append(",\"elapsedMs\":").Append(clock.ElapsedMilliseconds.ToString(CultureInfo.InvariantCulture)).Append("}");
        return sb.ToString();
    }

    private static string KeyLine(int vk, int scan, bool down, bool extended, bool injected)
    {
        StringBuilder sb = new StringBuilder();
        sb.Append("{\"t\":\"key\",\"vk\":").Append(vk.ToString(CultureInfo.InvariantCulture));
        sb.Append(",\"scan\":").Append(scan.ToString(CultureInfo.InvariantCulture));
        sb.Append(",\"down\":").Append(down ? "true" : "false");
        sb.Append(",\"extended\":").Append(extended ? "true" : "false");
        sb.Append(",\"injected\":").Append(injected ? "true" : "false");
        sb.Append(",\"at\":\"").Append(Now()).Append("\"");
        sb.Append(",\"elapsedMs\":").Append(clock.ElapsedMilliseconds.ToString(CultureInfo.InvariantCulture)).Append("}");
        return sb.ToString();
    }

    private static string StopLine(string reason)
    {
        StringBuilder sb = new StringBuilder();
        sb.Append("{\"t\":\"stop\",\"reason\":\"").Append(reason).Append("\"");
        sb.Append(",\"dropped\":").Append(Interlocked.Read(ref dropped).ToString(CultureInfo.InvariantCulture));
        sb.Append(",\"at\":\"").Append(Now()).Append("\"");
        sb.Append(",\"elapsedMs\":").Append(clock.ElapsedMilliseconds.ToString(CultureInfo.InvariantCulture)).Append("}");
        return sb.ToString();
    }

    private static string HwndHex(IntPtr hwnd)
    {
        return "0x" + hwnd.ToInt64().ToString("X16", CultureInfo.InvariantCulture);
    }

    private static void TryEnableDpiAwareness()
    {
        try
        {
            SetProcessDpiAwarenessContext(new IntPtr(-4));
            return;
        }
        catch (Exception)
        {
        }
        try
        {
            SetProcessDPIAware();
        }
        catch (Exception)
        {
        }
    }

    private static IntPtr FindWindowForPid(int pid)
    {
        IntPtr best = IntPtr.Zero;
        long bestArea = 0;
        enumProc = delegate(IntPtr hwnd, IntPtr lParam)
        {
            uint owner;
            GetWindowThreadProcessId(hwnd, out owner);
            if ((int)owner != pid) return true;
            if (!IsWindowVisible(hwnd)) return true;
            IntPtr root = GetAncestor(hwnd, GA_ROOT);
            if (root != hwnd) return true;
            RECT rect;
            if (!GetClientRect(hwnd, out rect)) return true;
            long area = (long)(rect.Right - rect.Left) * (long)(rect.Bottom - rect.Top);
            if (area > bestArea)
            {
                bestArea = area;
                best = hwnd;
            }
            return true;
        };
        EnumWindows(enumProc, IntPtr.Zero);
        return best;
    }
}
'@

try {
  Add-Type -TypeDefinition $source -Language CSharp -ErrorAction Stop
}
catch {
  [Console]::Error.WriteLine("Add-Type failed: $($_.Exception.Message)")
  exit 3
}

exit [LingyiInputHook]::Run($TargetPid, $Hwnd, $outFull, $stopFull, $ParentPid)
