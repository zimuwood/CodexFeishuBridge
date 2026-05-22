@echo off
cd /d E:\CodexFeishuBridge
node src\weather-push.js >> logs\weather-task.out.log 2>> logs\weather-task.err.log
