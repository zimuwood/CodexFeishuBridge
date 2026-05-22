#!/usr/bin/env node
import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { startAiHotspotsScheduler } from './ai-hotspots-scheduler.js';

const logDir = path.resolve(process.env.LOG_DIR || 'logs');
const logFile = path.join(logDir, 'ai-hotspots-scheduler.log');
fs.mkdirSync(logDir, { recursive: true });

function log(level, message, meta = undefined) {
  const line = JSON.stringify({
    ts: new Date().toISOString(),
    level,
    message,
    ...(meta ? { meta } : {})
  });
  fs.appendFileSync(logFile, `${line}\n`, 'utf8');
  console[level === 'error' ? 'error' : 'log'](`[ai-hotspots-scheduler] ${message}`);
}

startAiHotspotsScheduler({
  chatId: process.env.AI_HOTSPOTS_CHAT_ID,
  time: process.env.AI_HOTSPOTS_TIME || '08:30',
  dryRun: ['1', 'true', 'yes', 'on'].includes(String(process.env.AI_HOTSPOTS_DRY_RUN || '').toLowerCase()),
  statusFile: process.env.JOB_STATUS_FILE || 'data/job-status.json',
  statusLimit: Number(process.env.JOB_STATUS_LIMIT || 100),
  logger: log,
  keepAlive: true
});
