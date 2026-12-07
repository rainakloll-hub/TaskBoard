; Веб-установщик приложения «Лист» для Windows (NSIS 3, Unicode)
; Сборка:
;   makensis /INPUTCHARSET UTF8 /DGITHUB_REPO="owner/repo" /DAPP_VERSION="1.0.2" /DFILE_VERSION="1.0.2.0" /DOUT_FILE="dist-electron\List-WebSetup.exe" electron\installer\web-setup.nsi

Unicode True

!ifndef GITHUB_REPO
  !error "Не задан репозиторий GitHub. Передайте /DGITHUB_REPO=owner/repo при запуске makensis."
!endif

!ifndef APP_VERSION
  !define APP_VERSION "1.0.0"
!endif

!ifndef FILE_VERSION
  !define FILE_VERSION "1.0.0.0"
!endif

!ifndef OUT_FILE
  !define OUT_FILE "..\..\dist-electron\List-WebSetup.exe"
!endif

!define APP_NAME "Лист"
!define LATEST_BASE_URL "https://github.com/${GITHUB_REPO}/releases/latest/download"
!define LATEST_YML_URL "${LATEST_BASE_URL}/latest.yml"

!define GWL_STYLE -16
!define PBS_MARQUEE 0x0008
!define PBM_SETMARQUEE 0x040A

Name "${APP_NAME}"
Caption "Установка «${APP_NAME}»"
OutFile "${OUT_FILE}"
RequestExecutionLevel user
SetCompressor /SOLID lzma
AutoCloseWindow true
ShowInstDetails nevershow
BrandingText "Веб-установщик «${APP_NAME}»"

!include "MUI2.nsh"
!include "LogicLib.nsh"

!ifdef ICON_FILE
  !define MUI_ICON "${ICON_FILE}"
!endif

!define MUI_PAGE_HEADER_TEXT "Установка «${APP_NAME}»"
!define MUI_PAGE_HEADER_SUBTEXT "Автоматическая загрузка и установка последней версии"
!define MUI_INSTFILESPAGE_FINISHHEADER_TEXT "Установка завершена"
!define MUI_INSTFILESPAGE_FINISHHEADER_SUBTEXT "Приложение «${APP_NAME}» готово к работе."
!define MUI_INSTFILESPAGE_ABORTHEADER_TEXT "Установка прервана"
!define MUI_INSTFILESPAGE_ABORTHEADER_SUBTEXT "Не удалось завершить установку «${APP_NAME}»."

!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_LANGUAGE "Russian"

VIProductVersion "${FILE_VERSION}"
VIFileVersion "${FILE_VERSION}"
VIAddVersionKey /LANG=${LANG_RUSSIAN} "ProductName" "${APP_NAME}"
VIAddVersionKey /LANG=${LANG_RUSSIAN} "FileDescription" "Веб-установщик приложения «${APP_NAME}»"
VIAddVersionKey /LANG=${LANG_RUSSIAN} "FileVersion" "${APP_VERSION}"
VIAddVersionKey /LANG=${LANG_RUSSIAN} "ProductVersion" "${APP_VERSION}"
VIAddVersionKey /LANG=${LANG_RUSSIAN} "CompanyName" "${APP_NAME}"
VIAddVersionKey /LANG=${LANG_RUSSIAN} "LegalCopyright" "${APP_NAME}"

Var ReleaseVersion
Var InstallerFileName
Var DownloadUrl
Var TempYmlPath
Var TempSetupPath

Function .onInit
  InitPluginsDir
  StrCpy $TempYmlPath "$PLUGINSDIR\latest.yml"
  StrCpy $TempSetupPath "$PLUGINSDIR\List-Setup.exe"
FunctionEnd

Function EnableProgressMarquee
  FindWindow $0 "#32770" "" $HWNDPARENT
  GetDlgItem $1 $0 1004
  ${If} $1 != 0
    System::Call "user32::GetWindowLong(p r1, i ${GWL_STYLE}) i .r2"
    IntOp $2 $2 | ${PBS_MARQUEE}
    System::Call "user32::SetWindowLong(p r1, i ${GWL_STYLE}, i r2)"
    SendMessage $1 ${PBM_SETMARQUEE} 1 30
  ${EndIf}
FunctionEnd

Function DisableProgressMarquee
  FindWindow $0 "#32770" "" $HWNDPARENT
  GetDlgItem $1 $0 1004
  ${If} $1 != 0
    SendMessage $1 ${PBM_SETMARQUEE} 0 0
    System::Call "user32::GetWindowLong(p r1, i ${GWL_STYLE}) i .r2"
    IntOp $2 $2 & 0xFFFFFFF7
    System::Call "user32::SetWindowLong(p r1, i ${GWL_STYLE}, i r2)"
  ${EndIf}
FunctionEnd

; Вход: $R0 = URL, $R1 = путь сохранения
; Выход: $0 = "0" при успехе, иначе код ошибки
Function DownloadFile
  Delete "$R1"

  ${If} ${FileExists} "$SYSDIR\curl.exe"
    nsExec::ExecToStack '"$SYSDIR\curl.exe" -fSL --retry 2 --retry-delay 2 --connect-timeout 20 --max-time 600 --ssl-no-revoke -H "Cache-Control: no-cache" -A "List-WebSetup" -o "$R1" "$R0"'
    Pop $0
    Pop $1
  ${Else}
    System::Call 'kernel32::SetEnvironmentVariable(t "LIST_DL_URL", t R0)'
    System::Call 'kernel32::SetEnvironmentVariable(t "LIST_DL_OUT", t R1)'
    nsExec::ExecToStack `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "[Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12; Invoke-WebRequest -UseBasicParsing -Uri $$env:LIST_DL_URL -OutFile $$env:LIST_DL_OUT"`
    Pop $0
    Pop $1
  ${EndIf}

  ${If} $0 == "0"
    ${IfNot} ${FileExists} "$R1"
      StrCpy $0 "1"
    ${EndIf}
  ${EndIf}
FunctionEnd

; Вход: $R1 = путь к файлу, $R2 = минимальный размер в байтах
; Выход: $0 = "1" если размер >= $R2, иначе "0"
Function CheckFileMinSize
  ClearErrors
  FileOpen $R3 "$R1" r
  ${If} ${Errors}
    StrCpy $0 "0"
    Return
  ${EndIf}
  FileSeek $R3 0 END $R4
  FileClose $R3
  ${If} $R4 >= $R2
    StrCpy $0 "1"
  ${Else}
    StrCpy $0 "0"
  ${EndIf}
FunctionEnd

; Вход/выход: $R8 — обрезает пробелы, табы, переводы строк и внешние кавычки
Function TrimValue
  ${Do}
    StrLen $R7 $R8
    ${If} $R7 == 0
      ${Break}
    ${EndIf}
    StrCpy $R9 $R8 1 -1
    ${If} $R9 == "$\r"
    ${OrIf} $R9 == "$\n"
    ${OrIf} $R9 == " "
    ${OrIf} $R9 == "$\t"
      StrCpy $R8 $R8 -1
    ${Else}
      ${Break}
    ${EndIf}
  ${Loop}

  ${Do}
    StrLen $R7 $R8
    ${If} $R7 == 0
      ${Break}
    ${EndIf}
    StrCpy $R9 $R8 1
    ${If} $R9 == " "
    ${OrIf} $R9 == "$\t"
      StrCpy $R8 $R8 "" 1
    ${Else}
      ${Break}
    ${EndIf}
  ${Loop}

  StrLen $R7 $R8
  ${If} $R7 >= 2
    StrCpy $R9 $R8 1
    StrCpy $R6 $R8 1 -1
    ${If} $R9 == "'"
    ${AndIf} $R6 == "'"
      StrCpy $R8 $R8 "" 1
      StrCpy $R8 $R8 -1
    ${ElseIf} $R9 == '"'
    ${AndIf} $R6 == '"'
      StrCpy $R8 $R8 "" 1
      StrCpy $R8 $R8 -1
    ${EndIf}
  ${EndIf}
FunctionEnd

; Вход: $R8 = имя файла из latest.yml
; Выход: $R7 = "1" если безопасное имя .exe, иначе "0"
Function ValidateInstallerFileName
  StrCpy $R7 "0"
  StrLen $R4 $R8
  ${If} $R4 < 5
    Return
  ${EndIf}

  StrCpy $R6 $R8 4 -4
  ${If} $R6 != ".exe"
    Return
  ${EndIf}

  StrCpy $R5 0
  ${While} $R5 < $R4
    StrCpy $R6 $R8 1 $R5
    ${If} $R6 == "/"
    ${OrIf} $R6 == "\"
    ${OrIf} $R6 == ":"
    ${OrIf} $R6 == "?"
    ${OrIf} $R6 == "#"
    ${OrIf} $R6 == "&"
    ${OrIf} $R6 == "%"
    ${OrIf} $R6 == " "
    ${OrIf} $R6 == "$\t"
    ${OrIf} $R6 == "'"
    ${OrIf} $R6 == '"'
    ${OrIf} $R6 == "<"
    ${OrIf} $R6 == ">"
    ${OrIf} $R6 == "|"
    ${OrIf} $R6 == "*"
      Return
    ${EndIf}

    ${If} $R6 == "."
      IntOp $R9 $R5 + 1
      ${If} $R9 < $R4
        StrCpy $R3 $R8 1 $R9
        ${If} $R3 == "."
          Return
        ${EndIf}
      ${EndIf}
    ${EndIf}

    IntOp $R5 $R5 + 1
  ${EndWhile}

  StrCpy $R7 "1"
FunctionEnd

; Разбирает $TempYmlPath и заполняет $ReleaseVersion и $InstallerFileName
Function ParseLatestYml
  StrCpy $ReleaseVersion ""
  StrCpy $InstallerFileName ""

  ClearErrors
  FileOpen $R2 "$TempYmlPath" r
  ${If} ${Errors}
    Return
  ${EndIf}

  ${Do}
    ClearErrors
    FileRead $R2 $R3
    ${If} ${Errors}
      ${Break}
    ${EndIf}

    StrCpy $R4 $R3 8
    ${If} $R4 == "version:"
    ${AndIf} $ReleaseVersion == ""
      StrCpy $R8 $R3 "" 8
      Call TrimValue
      StrCpy $ReleaseVersion $R8
    ${EndIf}

    StrCpy $R4 $R3 5
    ${If} $R4 == "path:"
    ${AndIf} $InstallerFileName == ""
      StrCpy $R8 $R3 "" 5
      Call TrimValue
      StrCpy $InstallerFileName $R8
    ${EndIf}
  ${Loop}

  FileClose $R2

  ${If} $InstallerFileName != ""
    StrCpy $R8 $InstallerFileName
    Call ValidateInstallerFileName
    ${If} $R7 != "1"
      StrCpy $InstallerFileName ""
    ${EndIf}
  ${EndIf}
FunctionEnd

Section "Install"
  SetDetailsPrint textonly

fetch_metadata:
  Call EnableProgressMarquee
  DetailPrint "Поиск последней версии «${APP_NAME}» на GitHub..."
  StrCpy $R0 "${LATEST_YML_URL}"
  StrCpy $R1 "$TempYmlPath"
  Call DownloadFile
  ${If} $0 != "0"
    Call DisableProgressMarquee
    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION \
      "Не удалось подключиться к GitHub и получить данные о последней версии «${APP_NAME}».$\r$\n$\r$\nПроверьте подключение к интернету и нажмите «Повтор», либо «Отмена» для выхода." \
      IDRETRY fetch_metadata
    Delete "$TempYmlPath"
    Quit
  ${EndIf}

  Call ParseLatestYml
  ${If} $InstallerFileName == ""
    Call DisableProgressMarquee
    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION \
      "Не удалось определить файл установщика из метаданных последнего релиза (latest.yml).$\r$\n$\r$\nПроверьте интернет-соединение или повторите попытку позже." \
      IDRETRY fetch_metadata
    Delete "$TempYmlPath"
    Quit
  ${EndIf}

  StrCpy $DownloadUrl "${LATEST_BASE_URL}/$InstallerFileName"

download_installer:
  Call EnableProgressMarquee
  ${If} $ReleaseVersion != ""
    DetailPrint "Скачивание «${APP_NAME}» $ReleaseVersion..."
  ${Else}
    DetailPrint "Скачивание установщика «${APP_NAME}»..."
  ${EndIf}

  StrCpy $R0 "$DownloadUrl"
  StrCpy $R1 "$TempSetupPath"
  Call DownloadFile
  ${If} $0 == "0"
    StrCpy $R1 "$TempSetupPath"
    StrCpy $R2 102400
    Call CheckFileMinSize
    ${If} $0 != "1"
      StrCpy $0 "invalid_size"
    ${Else}
      StrCpy $0 "0"
    ${EndIf}
  ${EndIf}

  ${If} $0 != "0"
    Call DisableProgressMarquee
    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION \
      "Не удалось скачать установщик «${APP_NAME}» ($InstallerFileName).$\r$\n$\r$\nПроверьте подключение к интернету и нажмите «Повтор», либо «Отмена» для выхода." \
      IDRETRY download_installer
    Delete "$TempYmlPath"
    Delete "$TempSetupPath"
    Quit
  ${EndIf}

  ${If} $ReleaseVersion != ""
    DetailPrint "Установка «${APP_NAME}» $ReleaseVersion..."
  ${Else}
    DetailPrint "Установка «${APP_NAME}»..."
  ${EndIf}

  StrCpy $0 "-1"
  ClearErrors
  ExecWait '"$TempSetupPath" /S --force-run' $0
  ${If} ${Errors}
  ${OrIf} $0 != 0
    Call DisableProgressMarquee
    Delete "$TempYmlPath"
    Delete "$TempSetupPath"
    MessageBox MB_OK|MB_ICONSTOP \
      "Не удалось завершить установку «${APP_NAME}» (код ошибки: $0).$\r$\n$\r$\nПопробуйте запустить установщик ещё раз."
    Abort
  ${EndIf}

  Delete "$TempYmlPath"
  Delete "$TempSetupPath"
  Call DisableProgressMarquee
  DetailPrint "Установка «${APP_NAME}» завершена."
SectionEnd
