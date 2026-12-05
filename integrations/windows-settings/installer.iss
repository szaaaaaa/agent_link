[Setup]
AppId=AgentLink.Desktop
AppName=Agent Link
AppVersion={#AppVersion}
DefaultDirName={localappdata}\Programs\Agent Link
DefaultGroupName=Agent Link
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
OutputBaseFilename=Agent-Link-Setup
OutputDir={#Output}
SetupIconFile={#Stage}\integrations\windows-settings\agent-link.ico
UninstallDisplayIcon={app}\integrations\windows-settings\agent-link.ico
Compression=lzma2
SolidCompression=yes
WizardStyle=modern

[Tasks]
Name: desktopicon; Description: "Create a desktop shortcut"

[Files]
Source: "{#Stage}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{group}\Agent Link App"; Filename: "{sys}\WindowsPowerShell\v1.0\powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -STA -WindowStyle Hidden -File ""{app}\integrations\windows-settings\settings.ps1"""; IconFilename: "{app}\integrations\windows-settings\agent-link.ico"
Name: "{userdesktop}\Agent Link App"; Filename: "{sys}\WindowsPowerShell\v1.0\powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -STA -WindowStyle Hidden -File ""{app}\integrations\windows-settings\settings.ps1"""; IconFilename: "{app}\integrations\windows-settings\agent-link.ico"; Tasks: desktopicon

[UninstallRun]
Filename: "{app}\node.exe"; Parameters: """{app}\dist\cli.js"" daemon stop"; Flags: runhidden; RunOnceId: "StopAgentLink"

[Run]
Filename: "{sys}\WindowsPowerShell\v1.0\powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -STA -WindowStyle Hidden -File ""{app}\integrations\windows-settings\settings.ps1"""; Description: "Open Agent Link"; Flags: postinstall nowait skipifsilent
