@echo off
rem Minimal stand-in for depot_tools' `autoninja`, used by tests that aren't
rem exercising the real depot_tools bootstrap (see tests/sandbox.js).
rem It builds nothing, and fails when the cwd has an `.autoninja-fail` file.
if exist .autoninja-fail (
  exit /b 1
)
exit /b 0
