; AgentWorkroom installer (Inno Setup 6). Built by `npm run build:installer`, which passes
; /DAppVersion=<package.json version> and expects build\app\ from `npm run build:exe`.

#ifndef AppVersion
  #define AppVersion "0.0.0"
#endif

[Setup]
AppId={{49B6FD0C-545F-472A-BD23-63A815963DC1}
AppName=AgentWorkroom
AppVersion={#AppVersion}
AppVerName=AgentWorkroom {#AppVersion}
AppPublisher=PhilVon
AppPublisherURL=https://github.com/PhilVon/agentworkroom
AppComments=A live, watch-only office floor of every AI coding agent on this machine.
; per-user install: no admin prompt; {autopf} resolves to %LOCALAPPDATA%\Programs
PrivilegesRequired=lowest
DefaultDirName={autopf}\AgentWorkroom
DefaultGroupName=AgentWorkroom
DisableProgramGroupPage=yes
OutputDir=..\build\installer
OutputBaseFilename=AgentWorkroom-Setup-{#AppVersion}
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
UninstallDisplayName=AgentWorkroom
UninstallDisplayIcon={app}\AgentWorkroom.exe
CloseApplications=force
RestartApplications=no

[Tasks]
Name: "desktopicon"; Description: "Create a &desktop shortcut"; GroupDescription: "Shortcuts:"; Flags: unchecked
Name: "startup"; Description: "Start AgentWorkroom when I sign in to Windows (minimised)"; GroupDescription: "Shortcuts:"; Flags: unchecked
Name: "hooks"; Description: "Install Claude Code hooks for instant status (edits %USERPROFILE%\.claude\settings.json; a backup is made first, and uninstalling removes them)"; GroupDescription: "Claude Code:"; Flags: unchecked

[Files]
Source: "..\build\app\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{group}\AgentWorkroom"; Filename: "{app}\AgentWorkroom.exe"; Parameters: "--open"; WorkingDir: "{app}"; Comment: "Open the live agent floor (the console window is the server; close it to stop)"
Name: "{group}\AgentWorkroom (demo floor)"; Filename: "{app}\AgentWorkroom.exe"; Parameters: "--demo --port 4778 --open"; WorkingDir: "{app}"; Comment: "Synthetic agents, reads no transcripts"
Name: "{group}\README"; Filename: "{app}\README.md"
Name: "{group}\Uninstall AgentWorkroom"; Filename: "{uninstallexe}"
Name: "{autodesktop}\AgentWorkroom"; Filename: "{app}\AgentWorkroom.exe"; Parameters: "--open"; WorkingDir: "{app}"; Tasks: desktopicon
Name: "{userstartup}\AgentWorkroom"; Filename: "{app}\AgentWorkroom.exe"; WorkingDir: "{app}"; Tasks: startup; Flags: runminimized

[Run]
Filename: "{app}\AgentWorkroom.exe"; Parameters: "install-hooks"; WorkingDir: "{app}"; Tasks: hooks; Flags: runhidden waituntilterminated; StatusMsg: "Installing Claude Code hooks..."
Filename: "{app}\AgentWorkroom.exe"; Parameters: "--open"; WorkingDir: "{app}"; Description: "Open AgentWorkroom now"; Flags: postinstall nowait skipifsilent

[UninstallRun]
; remove only AgentWorkroom's own hook entries (settings.json is backed up first; a no-op if none)
Filename: "{app}\AgentWorkroom.exe"; Parameters: "uninstall-hooks --this-exe"; Flags: runhidden waituntilterminated; RunOnceId: "RemoveHooks"
Filename: "{sys}\taskkill.exe"; Parameters: "/F /IM AgentWorkroom.exe"; Flags: runhidden waituntilterminated; RunOnceId: "StopServer"
