# A terminal for one program on Windows (harnesses.md, "How the login runs"): runs the command under a pseudoconsole
# (ConPTY, in Windows since 1809) of the given size, copies what it draws to stdout and types stdin into it, and
# exits with its exit code. The server starts this with powershell.exe where macOS has `expect` and Linux `script`,
# so a sign-in that prints nothing without a terminal (Claude Code's setup-token) gets one here too. The command
# comes as base64 JSON ({"argv": [...]}), so no argument is ever read as one of PowerShell's own. The program
# is put in a job that ends with this process, so stopping the terminal stops the program.
param(
  [int]$Cols = 120,
  [int]$Rows = 40,
  [Parameter(Mandatory = $true)][string]$CommandBase64
)
$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @"
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using Microsoft.Win32.SafeHandles;

public static class ConPty {
  [StructLayout(LayoutKind.Sequential)] public struct COORD { public short X; public short Y; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct STARTUPINFO {
    public int cb; public string lpReserved; public string lpDesktop; public string lpTitle;
    public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
    public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
  }
  [StructLayout(LayoutKind.Sequential)] struct STARTUPINFOEX { public STARTUPINFO StartupInfo; public IntPtr lpAttributeList; }
  [StructLayout(LayoutKind.Sequential)] struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }
  [StructLayout(LayoutKind.Sequential)]
  struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
    public long PerProcessUserTimeLimit, PerJobUserTimeLimit; public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize; public uint ActiveProcessLimit; public UIntPtr Affinity;
    public uint PriorityClass, SchedulingClass;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct IO_COUNTERS { public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount, ReadTransferCount, WriteTransferCount, OtherTransferCount; }
  [StructLayout(LayoutKind.Sequential)]
  struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
    public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation; public IO_COUNTERS IoInfo;
    public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
  }

  [DllImport("kernel32.dll", SetLastError = true)] static extern bool CreatePipe(out IntPtr hReadPipe, out IntPtr hWritePipe, IntPtr lpPipeAttributes, int nSize);
  [DllImport("kernel32.dll", SetLastError = true)] static extern int CreatePseudoConsole(COORD size, IntPtr hInput, IntPtr hOutput, uint dwFlags, out IntPtr phPC);
  [DllImport("kernel32.dll", SetLastError = true)] static extern void ClosePseudoConsole(IntPtr hPC);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool InitializeProcThreadAttributeList(IntPtr lpAttributeList, int dwAttributeCount, int dwFlags, ref IntPtr lpSize);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool UpdateProcThreadAttribute(IntPtr lpAttributeList, uint dwFlags, IntPtr Attribute, IntPtr lpValue, IntPtr cbSize, IntPtr lpPreviousValue, IntPtr lpReturnSize);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool CreateProcessW(string lpApplicationName, string lpCommandLine, IntPtr lpProcessAttributes, IntPtr lpThreadAttributes, bool bInheritHandles, uint dwCreationFlags, IntPtr lpEnvironment, string lpCurrentDirectory, ref STARTUPINFOEX lpStartupInfo, out PROCESS_INFORMATION lpProcessInformation);
  [DllImport("kernel32.dll", SetLastError = true)] static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr hObject);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateJobObjectW(IntPtr lpJobAttributes, string lpName);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr hJob, int JobObjectInfoClass, IntPtr lpJobObjectInfo, uint cbJobObjectInfoLength);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr GetStdHandle(int nStdHandle);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetStdHandle(int nStdHandle, IntPtr hHandle);

  const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
  const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
  const int JobObjectExtendedLimitInformation = 9;
  static readonly IntPtr PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE = (IntPtr)0x00020016;

  static void Check(bool ok, string what) {
    if (ok) return;
    int error = Marshal.GetLastWin32Error();
    throw new System.ComponentModel.Win32Exception(error, what + " failed (" + error + "): " + new System.ComponentModel.Win32Exception(error).Message);
  }

  public static int Run(short cols, short rows, string commandLine) {
    IntPtr inRead, inWrite, outRead, outWrite;
    Check(CreatePipe(out inRead, out inWrite, IntPtr.Zero, 0), "CreatePipe");
    Check(CreatePipe(out outRead, out outWrite, IntPtr.Zero, 0), "CreatePipe");
    IntPtr pc;
    int hr = CreatePseudoConsole(new COORD { X = cols, Y = rows }, inRead, outWrite, 0, out pc);
    if (hr != 0) throw new System.ComponentModel.Win32Exception(hr, "CreatePseudoConsole");
    CloseHandle(inRead);
    CloseHandle(outWrite);

    IntPtr job = CreateJobObjectW(IntPtr.Zero, null);
    var limits = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    int limitsSize = Marshal.SizeOf(limits);
    IntPtr limitsPtr = Marshal.AllocHGlobal(limitsSize);
    Marshal.StructureToPtr(limits, limitsPtr, false);
    Check(SetInformationJobObject(job, JobObjectExtendedLimitInformation, limitsPtr, (uint)limitsSize), "SetInformationJobObject");

    IntPtr listSize = IntPtr.Zero;
    InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref listSize);
    var si = new STARTUPINFOEX();
    si.StartupInfo.cb = Marshal.SizeOf(si);
    si.lpAttributeList = Marshal.AllocHGlobal(listSize);
    Check(InitializeProcThreadAttributeList(si.lpAttributeList, 1, 0, ref listSize), "InitializeProcThreadAttributeList");
    Check(UpdateProcThreadAttribute(si.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, pc, (IntPtr)IntPtr.Size, IntPtr.Zero, IntPtr.Zero), "UpdateProcThreadAttribute");
    // This process's own standard handles are the server's pipes. CreateProcess copies a console program's parent's
    // standard handles into it when they aren't console handles, even without inheritance, and the program would
    // then talk to the pipes instead of its pseudoconsole. With none set for a moment, it gets the console's.
    var stdout = Console.OpenStandardOutput();
    var stdin = Console.OpenStandardInput();
    IntPtr savedIn = GetStdHandle(-10), savedOut = GetStdHandle(-11), savedErr = GetStdHandle(-12);
    SetStdHandle(-10, IntPtr.Zero);
    SetStdHandle(-11, IntPtr.Zero);
    SetStdHandle(-12, IntPtr.Zero);
    PROCESS_INFORMATION pi;
    bool created = CreateProcessW(null, commandLine, IntPtr.Zero, IntPtr.Zero, false, EXTENDED_STARTUPINFO_PRESENT, IntPtr.Zero, null, ref si, out pi);
    int createError = Marshal.GetLastWin32Error();
    SetStdHandle(-10, savedIn);
    SetStdHandle(-11, savedOut);
    SetStdHandle(-12, savedErr);
    if (!created) throw new System.ComponentModel.Win32Exception(createError, "CreateProcess failed (" + createError + "): " + new System.ComponentModel.Win32Exception(createError).Message);
    AssignProcessToJobObject(job, pi.hProcess);

    var fromPty = new FileStream(new SafeFileHandle(outRead, true), FileAccess.Read);
    var toPty = new FileStream(new SafeFileHandle(inWrite, true), FileAccess.Write);
    var reader = new Thread(() => {
      var buf = new byte[8192];
      try { int n; while ((n = fromPty.Read(buf, 0, buf.Length)) > 0) { stdout.Write(buf, 0, n); stdout.Flush(); } } catch { }
    });
    reader.IsBackground = true;
    reader.Start();
    var writer = new Thread(() => {
      var buf = new byte[4096];
      try { int n; while ((n = stdin.Read(buf, 0, buf.Length)) > 0) { toPty.Write(buf, 0, n); toPty.Flush(); } } catch { }
    });
    writer.IsBackground = true;
    writer.Start();

    WaitForSingleObject(pi.hProcess, 0xFFFFFFFF);
    uint code;
    GetExitCodeProcess(pi.hProcess, out code);
    // The console flushes what the program drew last when it closes; the reader then sees the end of the pipe.
    Thread.Sleep(100);
    ClosePseudoConsole(pc);
    reader.Join(3000);
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    return (int)code;
  }
}
"@

# A command line CreateProcess splits back into these arguments (the CommandLineToArgvW rules).
function Quote-Arg([string]$a) {
  if ($a -ne '' -and $a -notmatch '[\s"]') { return $a }
  $sb = New-Object System.Text.StringBuilder
  [void]$sb.Append('"')
  $backslashes = 0
  foreach ($ch in $a.ToCharArray()) {
    if ($ch -eq '\') { $backslashes++ }
    elseif ($ch -eq '"') { [void]$sb.Append('\' * ($backslashes * 2 + 1)); [void]$sb.Append('"'); $backslashes = 0 }
    else {
      if ($backslashes) { [void]$sb.Append('\' * $backslashes); $backslashes = 0 }
      [void]$sb.Append($ch)
    }
  }
  if ($backslashes) { [void]$sb.Append('\' * ($backslashes * 2)) }
  [void]$sb.Append('"')
  return $sb.ToString()
}

# The JSON is {"argv": [...]}: Windows PowerShell 5.1 hands a top-level array back as one object, a property's array as its items.
$decoded = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($CommandBase64)) | ConvertFrom-Json
$argv = @($decoded.argv | ForEach-Object { [string]$_ })
if ($argv.Count -eq 0) { [Console]::Error.WriteLine('windows-pty: no command'); exit 2 }
$commandLine = ($argv | ForEach-Object { Quote-Arg ([string]$_) }) -join ' '
exit [ConPty]::Run([int16]$Cols, [int16]$Rows, $commandLine)
