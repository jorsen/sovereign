@echo off
REM Rebuilds SovereignSetup.exe from Launcher.cs with the icon from
REM assets\sovereign.ico, using the C# compiler that comes with Windows
REM (.NET Framework 4), and copies it to public\download\ so the website
REM serves it at /download/SovereignSetup.exe.
cd /d "%~dp0.."
set CSC=%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe
if not exist "%CSC%" set CSC=%WINDIR%\Microsoft.NET\Framework\v4.0.30319\csc.exe
"%CSC%" /nologo /target:winexe /optimize+ /win32icon:assets\sovereign.ico /r:System.IO.Compression.dll /r:System.IO.Compression.FileSystem.dll /r:System.Windows.Forms.dll /r:System.Drawing.dll /out:SovereignSetup.exe installer\Launcher.cs
if errorlevel 1 exit /b 1
if not exist public\download mkdir public\download
copy /y SovereignSetup.exe public\download\SovereignSetup.exe >nul
