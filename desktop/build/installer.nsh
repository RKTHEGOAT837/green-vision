; Green Vision — installer additions
;
; Two things electron-builder's default NSIS script does not do for us.
;
; 1. A desktop shortcut that survives an UPDATE.
;
;    `createDesktopShortcut: "always"` covers the normal path, but an update
;    runs over an existing install and the shortcut can still end up missing -
;    which is what happened here: after several updates the machine had Start
;    menu entries and no desktop icon at all, while the download page promised
;    one. This recreates it unconditionally at the end of the install, using
;    the installed executable so the icon is the app's own.
;
; 2. Removing it again on uninstall, which nothing else does once we create
;    it ourselves. Leaving a dead shortcut behind after an uninstall is the
;    kind of litter that makes people distrust an installer.

; 3. Closing Green Vision before files are replaced.
;
;    electron-builder's own check only looks for GreenVision.exe owned by the
;    current user, and only kills that. Two things it misses broke installs on
;    other PCs ("Green Vision cannot be closed", then "Failed to uninstall old
;    application files: 2"):
;      - the bundled engine, resources\engine\python\python.exe, which keeps
;        running after a force-closed app and holds the install folder open;
;      - a copy started by an elevated installer ("Run Green Vision" on the
;        last page of an admin install), which a per-user taskkill can't stop.
;    So: ask the app to close, then force-close every process whose file sits
;    in a GreenVision install folder (any copy, any install mode).
;
;    The engine is matched by what it runs (python.exe -m greenplan.server),
;    not only by where it sits. 1.6.5 matched only *\GreenVision\resources\*
;    and missed it twice, so the old uninstaller still failed with
;    "Failed to uninstall old application files: 2" on some PCs:
;      - past a 110-character install path (long user name, OneDrive,
;        a chosen folder) engine.js starts it through the junction
;        %APPDATA%\Green Vision\e, so its path is ...\Green Vision\e\python;
;      - an install folder with any other name than GreenVision.
;    1.6.3's engine also outlives its app (fixed in 1.6.5), so on a PC
;    upgrading from 1.6.3 it is often still running with the app closed. If something
;    is still running, it can only be an elevated copy: say so plainly and let
;    the person close it and retry. Used by the installer and the uninstaller.
!macro customCheckAppRunning
  DetailPrint `Closing Green Vision and its engine...`
  nsExec::Exec `"$SYSDIR\taskkill.exe" /im "${APP_EXECUTABLE_FILENAME}" /t`
  Pop $R0
  Sleep 1500
  gvCloseLoop:
  nsExec::Exec `"$SYSDIR\taskkill.exe" /f /im "${APP_EXECUTABLE_FILENAME}" /t`
  Pop $R0
  nsExec::Exec `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "$$m = { Get-CimInstance Win32_Process | Where-Object { $$_.ProcessId -ne $$PID -and ($$_.Name -eq '${APP_EXECUTABLE_FILENAME}' -or ($$_.ExecutablePath -and ($$_.ExecutablePath -like '*\GreenVision\resources\*' -or $$_.ExecutablePath -like '*\Green Vision\e\*')) -or ($$_.Name -eq 'python.exe' -and $$_.CommandLine -like '*greenplan.server*')) } }; & $$m | ForEach-Object { Stop-Process -Id $$_.ProcessId -Force -ErrorAction SilentlyContinue }; for ($$i = 0; $$i -lt 10 -and @(& $$m).Count; $$i++) { Start-Sleep -Milliseconds 500 }; exit [int](@(& $$m).Count -gt 0)"`
  Pop $R0
  ${If} $R0 == 1
    MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "Green Vision is still running and could not be closed (it was probably started as administrator).$\r$\n$\r$\nClose Green Vision, including its icon near the clock, or restart the computer, then click Retry." /SD IDCANCEL IDRETRY gvCloseLoop
    Quit
  ${EndIf}
!macroend

!macro customInstall
  ; $INSTDIR\${APP_EXECUTABLE_FILENAME} is the real binary, so the shortcut
  ; takes its icon from the exe's own resources - the Green Vision mark that
  ; electron-builder compiled in from build/icon.ico.
  CreateShortCut "$DESKTOP\${SHORTCUT_NAME}.lnk" \
                 "$INSTDIR\${APP_EXECUTABLE_FILENAME}" "" \
                 "$INSTDIR\${APP_EXECUTABLE_FILENAME}" 0

  ; Tell the shell the icon cache is stale. Without this Windows can keep
  ; showing a blank or previous icon for a shortcut it has seen before, which
  ; looks exactly like the icon being broken.
  System::Call 'shell32.dll::SHChangeNotify(i 0x08000000, i 0, i 0, i 0)'
!macroend

!macro customUnInstall
  Delete "$DESKTOP\${SHORTCUT_NAME}.lnk"
  System::Call 'shell32.dll::SHChangeNotify(i 0x08000000, i 0, i 0, i 0)'
!macroend
