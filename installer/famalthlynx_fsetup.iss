[Setup]
AppName=Famalth Lynx
AppId={{8C07A1B8-7BE7-4F73-9A89-42D8F7B9D322}
AppVersion=1.1.32
AppPublisher=Famalth Technologies
DefaultDirName={sd}\FamalthLynx
UsePreviousAppDir=yes
DefaultGroupName=Famalth Lynx
OutputBaseFilename=Famalth_Lynx_Installer
OutputDir=Output
Compression=lzma
SolidCompression=yes
DisableProgramGroupPage=yes
PrivilegesRequired=admin
ArchitecturesInstallIn64BitMode=x64compatible
CloseApplications=no
RestartApplications=no


[Files]
; Famalth Lynx client files
Source: "server_config.default.json"; DestDir: "{app}"; DestName: "server_config.json"; Flags: onlyifdoesntexist uninsneveruninstall
Source: "..\build\windows\x64\runner\Release\*"; DestDir: "{app}"; Excludes: "server_config.json,server_port.txt"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "..\windows\runner\resources\app_icon.ico"; DestDir: "{app}\resources"; Flags: ignoreversion
Source: "vc_redist.x64.exe"; DestDir: "{tmp}"; Flags: deleteafterinstall

[Icons]
Name: "{group}\Famalth Lynx"; Filename: "{app}\FamalthLynx.exe"; IconFilename: "{app}\resources\app_icon.ico"
Name: "{commondesktop}\Famalth Lynx"; Filename: "{app}\FamalthLynx.exe"; IconFilename: "{app}\resources\app_icon.ico"; Tasks: desktopicon

[Tasks]
Name: "desktopicon"; Description: "Create a &desktop shortcut"; GroupDescription: "Additional icons:"

[Run]
; VC++ Redist is required for both Flutter Windows apps and Node.js
Filename: "{tmp}\vc_redist.x64.exe"; Parameters: "/install /quiet /norestart"; Check: NeedsVC

Filename: "{app}\FamalthLynx.exe"; WorkingDir: "{app}"; Flags: nowait postinstall skipifsilent

[Code]
function NeedsVC: Boolean;
var
  VCRuntimeInstalled: Cardinal;
begin
  if RegQueryDWordValue(HKEY_LOCAL_MACHINE, 'SOFTWARE\Microsoft\VisualStudio\14.0\VC\Runtimes\x64', 'Installed', VCRuntimeInstalled) or
     RegQueryDWordValue(HKEY_LOCAL_MACHINE, 'SOFTWARE\VisualStudio\14.0\VC\Runtimes\x64', 'Installed', VCRuntimeInstalled) then
  begin
    Result := (VCRuntimeInstalled <> 1);
  end
  else
  begin
    Result := True;
  end;
end;
