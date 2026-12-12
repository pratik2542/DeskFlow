!include "nsDialogs.nsh"

Var NativeHostConsent

!macro customPageAfterChangeDir
  Page custom NativeHostConsentPage NativeHostConsentLeave
!macroend

Function NativeHostConsentPage
  !insertmacro MUI_HEADER_TEXT "Windows remote control service" "Enable administrator and protected-desktop control"
  nsDialogs::Create 1018
  Pop $0
  ${NSD_CreateLabel} 0 0 100% 65u "DeskFlow installs a Windows system service to capture and control protected desktops for connections you approve. It runs as LocalSystem and starts with Windows. Removing DeskFlow removes the service and its local access key. Windows UAC stays enabled."
  Pop $0
  ${NSD_CreateCheckbox} 0 75u 100% 30u "I approve installing the DeskFlow Windows system service."
  Pop $NativeHostConsent
  nsDialogs::Show
FunctionEnd

Function NativeHostConsentLeave
  ${NSD_GetState} $NativeHostConsent $0
  ${If} $0 != ${BST_CHECKED}
    MessageBox MB_OK|MB_ICONEXCLAMATION "Approve the system service to continue, or cancel setup. No PowerShell or security-policy changes are needed."
    Abort
  ${EndIf}
FunctionEnd

!macro customInit
  IfSilent 0 +3
    MessageBox MB_OK|MB_ICONSTOP "Run DeskFlow setup interactively to review and approve its Windows system service."
    Abort
!macroend

!macro customInstall
  nsExec::ExecToStack /TIMEOUT=120000 '"$INSTDIR\resources\windows-native\DeskFlow.NativeHost.exe" --install-service'
  Pop $0
  Pop $1
  ${If} $0 != 0
    MessageBox MB_OK|MB_ICONSTOP "DeskFlow could not install its Windows service.$\r$\n$\r$\n$1$\r$\n$\r$\nSetup has not completed. Do not change UAC or execution policy. If this was an update, the service may remain stopped; retry a trusted installer."
    Abort
  ${EndIf}
  nsExec::ExecToStack '"$SYSDIR\netsh.exe" advfirewall firewall delete rule name="DeskFlow Remote Desktop"'
  Pop $0
  Pop $1
  nsExec::ExecToStack '"$SYSDIR\netsh.exe" advfirewall firewall add rule name="DeskFlow Remote Desktop" dir=in action=allow program="$INSTDIR\DeskFlow.exe" enable=yes profile=any'
  Pop $0
  Pop $1
  ${If} $0 != 0
    MessageBox MB_OK|MB_ICONEXCLAMATION "DeskFlow was installed, but Windows could not configure its inbound firewall rule. LAN connections may be unavailable.$\r$\n$1"
  ${EndIf}
!macroend

!macro customUnInstall
  nsExec::ExecToStack /TIMEOUT=120000 '"$INSTDIR\resources\windows-native\DeskFlow.NativeHost.exe" --uninstall-service'
  Pop $0
  Pop $1
  ${If} $0 != 0
    MessageBox MB_OK|MB_ICONSTOP "DeskFlow could not remove its Windows service. Uninstallation has stopped so its recovery files are kept.$\r$\n$\r$\n$1"
    Abort
  ${EndIf}
  nsExec::ExecToStack '"$SYSDIR\netsh.exe" advfirewall firewall delete rule name="DeskFlow Remote Desktop"'
  Pop $0
  Pop $1
!macroend
