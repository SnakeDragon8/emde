; EMDE NSIS Installer Hooks — Windows Explorer & Markdown Open-With Integration
; Registers HKCU ProgID, Default Programs Capabilities, and "使用 EMDE 打开" context menu
; with clean removal on uninstall.

!macro NSIS_HOOK_POSTINSTALL
  ; Use custom Markdown document icon installed alongside binary (fallback to main exe icon)
  StrCpy $R0 '"$INSTDIR\${MAINBINARYNAME}.exe",0'
  IfFileExists "$INSTDIR\icons\md-doc.ico" 0 +2
    StrCpy $R0 '"$INSTDIR\icons\md-doc.ico",0'

  ; 1. ProgID: EMDE.Markdown
  WriteRegStr HKCU "Software\Classes\EMDE.Markdown" "" "EMDE Markdown 文档"
  WriteRegStr HKCU "Software\Classes\EMDE.Markdown" "FriendlyTypeName" "EMDE Markdown 文档"
  WriteRegStr HKCU "Software\Classes\EMDE.Markdown\DefaultIcon" "" '$R0'
  WriteRegStr HKCU "Software\Classes\EMDE.Markdown\shell\open\command" "" '"$INSTDIR\${MAINBINARYNAME}.exe" "%1"'

  ; 2. Applications\<exe> (Open With dialog + SupportedTypes)
  WriteRegStr HKCU "Software\Classes\Applications\${MAINBINARYNAME}.exe" "FriendlyAppName" "EMDE — 嵌入式 Markdown 编辑器"
  WriteRegStr HKCU "Software\Classes\Applications\${MAINBINARYNAME}.exe\DefaultIcon" "" '"$INSTDIR\${MAINBINARYNAME}.exe",0'
  WriteRegStr HKCU "Software\Classes\Applications\${MAINBINARYNAME}.exe\shell\open\command" "" '"$INSTDIR\${MAINBINARYNAME}.exe" "%1"'
  WriteRegStr HKCU "Software\Classes\Applications\${MAINBINARYNAME}.exe\SupportedTypes" ".md" ""
  WriteRegStr HKCU "Software\Classes\Applications\${MAINBINARYNAME}.exe\SupportedTypes" ".markdown" ""
  WriteRegStr HKCU "Software\Classes\Applications\${MAINBINARYNAME}.exe\SupportedTypes" ".mdown" ""
  WriteRegStr HKCU "Software\Classes\Applications\${MAINBINARYNAME}.exe\SupportedTypes" ".mkd" ""
  WriteRegStr HKCU "Software\Classes\Applications\${MAINBINARYNAME}.exe\SupportedTypes" ".c" ""
  WriteRegStr HKCU "Software\Classes\Applications\${MAINBINARYNAME}.exe\SupportedTypes" ".h" ""
  WriteRegStr HKCU "Software\Classes\Applications\${MAINBINARYNAME}.exe\SupportedTypes" ".cpp" ""
  WriteRegStr HKCU "Software\Classes\Applications\${MAINBINARYNAME}.exe\SupportedTypes" ".hpp" ""
  WriteRegStr HKCU "Software\Classes\Applications\${MAINBINARYNAME}.exe\SupportedTypes" ".s" ""
  WriteRegStr HKCU "Software\Classes\Applications\${MAINBINARYNAME}.exe\SupportedTypes" ".ld" ""

  ; 3. OpenWithProgids for Markdown extensions
  WriteRegStr HKCU "Software\Classes\.md\OpenWithProgids" "EMDE.Markdown" ""
  WriteRegStr HKCU "Software\Classes\.markdown\OpenWithProgids" "EMDE.Markdown" ""
  WriteRegStr HKCU "Software\Classes\.mdown\OpenWithProgids" "EMDE.Markdown" ""
  WriteRegStr HKCU "Software\Classes\.mkd\OpenWithProgids" "EMDE.Markdown" ""

  ; 4. Windows Default Apps Capabilities
  WriteRegStr HKCU "Software\EMDE\Capabilities" "ApplicationName" "EMDE"
  WriteRegStr HKCU "Software\EMDE\Capabilities" "ApplicationDescription" "EMDE — 嵌入式 Markdown 编辑器"
  WriteRegStr HKCU "Software\EMDE\Capabilities" "ApplicationIcon" '"$INSTDIR\${MAINBINARYNAME}.exe",0'
  WriteRegStr HKCU "Software\EMDE\Capabilities\FileAssociations" ".md" "EMDE.Markdown"
  WriteRegStr HKCU "Software\EMDE\Capabilities\FileAssociations" ".markdown" "EMDE.Markdown"
  WriteRegStr HKCU "Software\EMDE\Capabilities\FileAssociations" ".mdown" "EMDE.Markdown"
  WriteRegStr HKCU "Software\EMDE\Capabilities\FileAssociations" ".mkd" "EMDE.Markdown"
  WriteRegStr HKCU "Software\RegisteredApplications" "EMDE" "Software\EMDE\Capabilities"

  ; 5. Explorer Right-Click Context Menu ("使用 EMDE 打开")
  WriteRegStr HKCU "Software\Classes\*\shell\EMDE" "" "使用 EMDE 打开"
  WriteRegStr HKCU "Software\Classes\*\shell\EMDE" "Icon" '"$INSTDIR\${MAINBINARYNAME}.exe",0'
  WriteRegStr HKCU "Software\Classes\*\shell\EMDE\command" "" '"$INSTDIR\${MAINBINARYNAME}.exe" "%1"'

  WriteRegStr HKCU "Software\Classes\Directory\shell\EMDE" "" "使用 EMDE 打开"
  WriteRegStr HKCU "Software\Classes\Directory\shell\EMDE" "Icon" '"$INSTDIR\${MAINBINARYNAME}.exe",0'
  WriteRegStr HKCU "Software\Classes\Directory\shell\EMDE\command" "" '"$INSTDIR\${MAINBINARYNAME}.exe" "%1"'

  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\EMDE" "" "使用 EMDE 打开"
  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\EMDE" "Icon" '"$INSTDIR\${MAINBINARYNAME}.exe",0'
  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\EMDE\command" "" '"$INSTDIR\${MAINBINARYNAME}.exe" "%V"'

  ; Notify Windows Shell to refresh icons & file associations immediately
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, i 0, i 0)'
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  DeleteRegKey HKCU "Software\Classes\EMDE.Markdown"
  DeleteRegKey HKCU "Software\Classes\Applications\${MAINBINARYNAME}.exe"
  DeleteRegKey HKCU "Software\EMDE"
  DeleteRegValue HKCU "Software\RegisteredApplications" "EMDE"
  DeleteRegValue HKCU "Software\Classes\.md\OpenWithProgids" "EMDE.Markdown"
  DeleteRegValue HKCU "Software\Classes\.markdown\OpenWithProgids" "EMDE.Markdown"
  DeleteRegValue HKCU "Software\Classes\.mdown\OpenWithProgids" "EMDE.Markdown"
  DeleteRegValue HKCU "Software\Classes\.mkd\OpenWithProgids" "EMDE.Markdown"

  DeleteRegKey HKCU "Software\Classes\*\shell\EMDE"
  DeleteRegKey HKCU "Software\Classes\Directory\shell\EMDE"
  DeleteRegKey HKCU "Software\Classes\Directory\Background\shell\EMDE"

  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, i 0, i 0)'
!macroend
