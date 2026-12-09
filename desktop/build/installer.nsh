!macro customInstall
  nsExec::ExecToStack 'netsh advfirewall firewall delete rule name="DeskFlow Remote Desktop"'
  nsExec::ExecToStack 'netsh advfirewall firewall add rule name="DeskFlow Remote Desktop" dir=in action=allow program="$INSTDIR\DeskFlow.exe" enable=yes profile=any'
!macroend
