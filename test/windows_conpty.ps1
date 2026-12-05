param(
  [Parameter(Mandatory = $true)][string]$Shell,
  [string]$BootstrapBase64 = "",
  [string]$CommandArgsBase64 = "",
  [int]$InterruptAfterMs = 0,
  [string]$TypedAfterPrompt = "",
  [int]$TimeoutMs = 10000
)

$code = @'
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

public static class ConPtyRunner {
  const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
  const int PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE = 0x00020016;
  const uint HANDLE_FLAG_INHERIT = 0x00000001;

  [StructLayout(LayoutKind.Sequential)]
  struct COORD { public short X; public short Y; }

  [StructLayout(LayoutKind.Sequential)]
  struct SECURITY_ATTRIBUTES {
    public int nLength;
    public IntPtr lpSecurityDescriptor;
    public int bInheritHandle;
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct STARTUPINFO {
    public int cb;
    public string lpReserved;
    public string lpDesktop;
    public string lpTitle;
    public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
    public short wShowWindow, cbReserved2;
    public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
  }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct STARTUPINFOEX {
    public STARTUPINFO StartupInfo;
    public IntPtr lpAttributeList;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct PROCESS_INFORMATION {
    public IntPtr hProcess;
    public IntPtr hThread;
    public int dwProcessId;
    public int dwThreadId;
  }

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool CreatePipe(out SafeFileHandle hReadPipe, out SafeFileHandle hWritePipe, ref SECURITY_ATTRIBUTES lpPipeAttributes, int nSize);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool SetHandleInformation(SafeFileHandle hObject, uint dwMask, uint dwFlags);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern int CreatePseudoConsole(COORD size, SafeFileHandle hInput, SafeFileHandle hOutput, uint dwFlags, out IntPtr phPC);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern void ClosePseudoConsole(IntPtr hPC);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool InitializeProcThreadAttributeList(IntPtr lpAttributeList, int dwAttributeCount, int dwFlags, ref IntPtr lpSize);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool UpdateProcThreadAttribute(IntPtr lpAttributeList, uint dwFlags, IntPtr Attribute, IntPtr lpValue, IntPtr cbSize, IntPtr lpPreviousValue, IntPtr lpReturnSize);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern void DeleteProcThreadAttributeList(IntPtr lpAttributeList);

  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  static extern bool CreateProcessW(string lpApplicationName, StringBuilder lpCommandLine, IntPtr lpProcessAttributes, IntPtr lpThreadAttributes, bool bInheritHandles, uint dwCreationFlags, IntPtr lpEnvironment, string lpCurrentDirectory, ref STARTUPINFOEX lpStartupInfo, out PROCESS_INFORMATION lpProcessInformation);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);

  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool CloseHandle(IntPtr hObject);

  public sealed class Result {
    public bool Exited;
    public uint ExitCode;
    public string Output;
  }

  public static Result Run(string commandLine, int interruptAfterMs, string typedAfterPrompt, int timeoutMs) {
    var sa = new SECURITY_ATTRIBUTES { nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES)), bInheritHandle = 0 };
    SafeFileHandle inRead, inWrite, outRead, outWrite;
    if (!CreatePipe(out inRead, out inWrite, ref sa, 0)) throw new IOException("CreatePipe in failed");
    if (!CreatePipe(out outRead, out outWrite, ref sa, 0)) throw new IOException("CreatePipe out failed");
    SetHandleInformation(inWrite, HANDLE_FLAG_INHERIT, 0);
    SetHandleInformation(outRead, HANDLE_FLAG_INHERIT, 0);

    IntPtr hPC = IntPtr.Zero;
    var hr = CreatePseudoConsole(new COORD { X = 100, Y = 14 }, inRead, outWrite, 0, out hPC);
    if (hr != 0) throw new IOException("CreatePseudoConsole failed: 0x" + hr.ToString("X"));

    inRead.Dispose();
    outWrite.Dispose();

    IntPtr lpSize = IntPtr.Zero;
    InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref lpSize);
    IntPtr attrList = Marshal.AllocHGlobal(lpSize);
    var si = new STARTUPINFOEX();
    si.StartupInfo.cb = Marshal.SizeOf(typeof(STARTUPINFOEX));
    si.StartupInfo.dwFlags = 0x00000100; // STARTF_USESTDHANDLES with null handles so child binds to ConPTY instead of parent's pipes
    si.lpAttributeList = attrList;

    if (!InitializeProcThreadAttributeList(attrList, 1, 0, ref lpSize))
      throw new IOException("InitializeProcThreadAttributeList failed");
    if (!UpdateProcThreadAttribute(attrList, 0, (IntPtr)PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, hPC, (IntPtr)IntPtr.Size, IntPtr.Zero, IntPtr.Zero))
      throw new IOException("UpdateProcThreadAttribute failed");

    PROCESS_INFORMATION pi;
    var cmd = new StringBuilder(commandLine);
    bool ok = CreateProcessW(null, cmd, IntPtr.Zero, IntPtr.Zero, false, EXTENDED_STARTUPINFO_PRESENT, IntPtr.Zero, null, ref si, out pi);
    DeleteProcThreadAttributeList(attrList);
    Marshal.FreeHGlobal(attrList);
    if (!ok) {
      ClosePseudoConsole(hPC);
      throw new IOException("CreateProcessW failed: " + Marshal.GetLastWin32Error());
    }

    var bufLock = new object();
    var output = new MemoryStream();
    var reader = new Thread(() => {
      using (var fs = new FileStream(outRead, FileAccess.Read)) {
        var tmp = new byte[4096];
        int n;
        try {
          while ((n = fs.Read(tmp, 0, tmp.Length)) > 0) {
            lock (bufLock) { output.Write(tmp, 0, n); }
          }
        } catch {}
      }
    });
    reader.IsBackground = true;
    reader.Start();

    using (var writer = new FileStream(inWrite, FileAccess.Write)) {
      var sw = System.Diagnostics.Stopwatch.StartNew();
      bool sentInterrupt = false;
      bool sentTyped = false;
      while (sw.ElapsedMilliseconds < timeoutMs) {
        if (WaitForSingleObject(pi.hProcess, 50) == 0) break;
        string snap;
        lock (bufLock) { snap = Encoding.UTF8.GetString(output.ToArray()); }
        if (interruptAfterMs > 0 && !sentInterrupt && snap.Contains(";start") && sw.ElapsedMilliseconds >= interruptAfterMs) {
          writer.WriteByte(0x03);
          writer.Flush();
          sentInterrupt = true;
        }
        if (!string.IsNullOrEmpty(typedAfterPrompt) && !sentTyped && (snap.Contains(";prompt") || (interruptAfterMs == 0 && snap.Contains(";exit;")))) {
          Thread.Sleep(250);
          var bytes = Encoding.UTF8.GetBytes(typedAfterPrompt);
          writer.Write(bytes, 0, bytes.Length);
          writer.Flush();
          sentTyped = true;
        }
      }
    }

    bool exited = WaitForSingleObject(pi.hProcess, 250) == 0;
    uint exitCode = 0;
    if (exited) {
      GetExitCodeProcess(pi.hProcess, out exitCode);
    } else {
      TerminateProcess(pi.hProcess, 0);
      WaitForSingleObject(pi.hProcess, 1000);
    }

    ClosePseudoConsole(hPC);
    reader.Join(1000);
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);

    string text;
    lock (bufLock) { text = Encoding.UTF8.GetString(output.ToArray()); }
    return new Result { Exited = exited, ExitCode = exitCode, Output = text };
  }
}
'@

Add-Type -TypeDefinition $code -Language CSharp
$quotedShell = if ($Shell -match '\s') { "`"$Shell`"" } else { $Shell }
if ($CommandArgsBase64 -ne "") {
  $argsText = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($CommandArgsBase64))
  $cmdLine = "$quotedShell -NoLogo -NoProfile -NoExit $argsText"
} else {
  $cmdLine = "$quotedShell -NoLogo -NoProfile -NoExit -EncodedCommand $BootstrapBase64"
}
$res = [ConPtyRunner]::Run($cmdLine, $InterruptAfterMs, $TypedAfterPrompt, $TimeoutMs)
@{
  exited = $res.Exited
  exitCode = $res.ExitCode
  output = $res.Output
} | ConvertTo-Json -Compress
