; Optional Inno Setup script to compile dist\BlindboxBridge into BlindboxBridge-Setup.exe
[Setup]
AppName=BlindboxBridge
AppVersion=0.2.0
DefaultDirName={localappdata}\BlindboxBridge
DefaultGroupName=BlindboxBridge
OutputDir=..\dist
OutputBaseFilename=BlindboxBridge-Setup
Compression=lzma2
SolidCompression=yes
PrivilegesRequired=lowest

[Files]
Source: "..\dist\BlindboxBridge\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{group}\BlindboxBridge"; Filename: "{app}\BlindboxBridge.exe"
Name: "{group}\Uninstall BlindboxBridge"; Filename: "{uninstallexe}"

[Run]
Filename: "powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -File ""{app}\install.ps1"""; Flags: runhidden waituntilterminated
Filename: "{app}\BlindboxBridge.exe"; Description: "Launch BlindboxBridge"; Flags: nowait postinstall skipifsilent

[UninstallRun]
Filename: "powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -File ""{app}\uninstall.ps1"""; Flags: runhidden waituntilterminated
