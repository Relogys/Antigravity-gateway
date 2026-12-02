' Antigravity Gateway hidden launcher.
' Task Scheduler starts this through wscript.exe (//B //NoLogo) so the gateway
' boots without any visible console window, even on Windows 11 systems where
' Windows Terminal is the default terminal host for console applications.
Option Explicit

Dim fso, shell, scriptDir, startScript, command, exitCode

Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
startScript = fso.BuildPath(scriptDir, "start-gateway.ps1")

If Not fso.FileExists(startScript) Then
    WScript.Quit 1
End If

command = "powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & startScript & """"

' 0 = completely hidden window; True = wait for exit so Task Scheduler
' reports Running while the gateway is up and flips to Ready on clean shutdown.
exitCode = shell.Run(command, 0, True)

WScript.Quit exitCode
