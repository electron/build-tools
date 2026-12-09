@echo off
rem Minimal stand-in for depot_tools' `gn`, used by tests that aren't
rem exercising the real depot_tools bootstrap (see tests/sandbox.js).
rem Like the real `gn`, it fails when the cwd has no `.gn` dotfile.
if not exist .gn (
  echo ERROR Can't find source root. 1>&2
  exit /b 1
)
exit /b 0
