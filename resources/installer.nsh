!macro customHeader
  !define MUI_WELCOMEPAGE_TITLE "Welcome to BhaScribe Setup"
  !define MUI_WELCOMEPAGE_TEXT "BhaScribe is a system-wide voice dictation tool for Windows, inspired by Wispr Flow.\r\n\r\nThis wizard will guide you through the installation of BhaScribe on your computer.\r\n\r\nClick Next to continue."
!macroend

!macro preInit
  ; Provide the install location up front. This avoids a crash in the NSIS
  ; per-user path detection (System.dll / SHGetKnownFolderPath) and makes the
  ; default folder explicit.
  WriteRegExpandStr HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation "$LOCALAPPDATA\Programs\BhaScribe"
!macroend

!macro customWelcomePage
  !insertmacro MUI_PAGE_WELCOME
!macroend
