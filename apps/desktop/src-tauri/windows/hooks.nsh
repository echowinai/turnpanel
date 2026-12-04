; Installer hooks for the Windows (NSIS) bundle, wired in by tauri.conf.json (bundle.windows.nsis.installerHooks).
;
; The shell's server and the programs it starts (node.exe, llama-server.exe, the add-on) run from the install
; folder and keep their executables and DLLs open. If one outlives the shell (a crash, Task Manager, or an update
; from a build whose updater exited without stopping the server), the installer can't replace or delete those files and stops
; with "Error opening file for writing". Before files change, stop every process whose program is inside the
; install folder, except the shell itself: Tauri's own check right after this hook asks before closing it.
; Matching by full path never touches the person's other node.exe or gh.exe.

!macro TURNPANEL_STOP_LEFTOVER_PROCESSES
  System::Call 'Kernel32::SetEnvironmentVariable(t "TURNPANEL_INSTDIR", t "$INSTDIR")'
  System::Call 'Kernel32::SetEnvironmentVariable(t "TURNPANEL_SHELL", t "$INSTDIR\${MAINBINARYNAME}.exe")'
  ; The installer is 32-bit: its $SYSDIR is SysWOW64, and a 32-bit PowerShell can't read a 64-bit process's
  ; path, so it would match nothing. Sysnative reaches the 64-bit one.
  StrCpy $1 "$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe"
  IfFileExists $1 +2 0
    StrCpy $1 "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe"
  nsExec::Exec `"$1" -NoProfile -NonInteractive -Command "$$dir = [IO.Path]::GetFullPath($$env:TURNPANEL_INSTDIR).TrimEnd('\') + '\'; $$shell = [IO.Path]::GetFullPath($$env:TURNPANEL_SHELL); $$left = @(Get-Process | Where-Object { $$_.Path -and $$_.Path.StartsWith($$dir, [StringComparison]::OrdinalIgnoreCase) -and -not $$_.Path.Equals($$shell, [StringComparison]::OrdinalIgnoreCase) }); $$left | Stop-Process -Force -ErrorAction SilentlyContinue; $$left | Wait-Process -Timeout 15 -ErrorAction SilentlyContinue"`
  Pop $0
!macroend

!macro NSIS_HOOK_PREINSTALL
  !insertmacro TURNPANEL_STOP_LEFTOVER_PROCESSES
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro TURNPANEL_STOP_LEFTOVER_PROCESSES
!macroend
