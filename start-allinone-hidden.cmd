@echo off
rem Runs allinone's local server with output appended to logs\server.log.
rem Called hidden by start-allinone.cmd via G:\dp_project\run-hidden.vbs.
cd /d G:\cc_project\allinone
if not exist logs mkdir logs
"C:\Program Files\nodejs\node.exe" server.mjs >> logs\server.log 2>&1
