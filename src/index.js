import 'dotenv/config';
import * as lark from '@larksuiteoapi/node-sdk';
import spawn from 'cross-spawn';
import fs from 'node:fs';
import path from 'node:path';
import { TaskStatusStore } from './task-status-store.js';
import { startWeatherScheduler } from './weather-scheduler.js';
import { startAiHotspotsScheduler } from './ai-hotspots-scheduler.js';

const config = {
  appId: requiredEnv('FEISHU_APP_ID'),
  appSecret: requiredEnv('FEISHU_APP_SECRET'),
  commandPrefix: Object.hasOwn(process.env, 'COMMAND_PREFIX') ? process.env.COMMAND_PREFIX : '/codex',
  codexWorkdir: path.resolve(process.env.CODEX_WORKDIR || process.cwd()),
  codexCommand: process.env.CODEX_COMMAND || (process.platform === 'win32' ? 'codex.cmd' : 'codex'),
  codexExecArgs: whitespaceEnv('CODEX_EXEC_ARGS', ['--skip-git-repo-check']),
  codexTimeoutMs: numberEnv('CODEX_TIMEOUT_MS', 20 * 60 * 1000),
  chunkSize: numberEnv('FEISHU_REPLY_CHUNK_SIZE', 3000),
  ackEmojiType: process.env.FEISHU_ACK_EMOJI_TYPE || 'OK',
  agentsFile: path.resolve(process.env.AGENTS_FILE || 'AGENTS.md'),
  memoryFile: path.resolve(process.env.MEMORY_FILE || 'memory.md'),
  historyFile: path.resolve(process.env.HISTORY_FILE || path.join('data', 'history.json')),
  historyTurns: numberEnv('HISTORY_TURNS', 8),
  jobStatusFile: path.resolve(process.env.JOB_STATUS_FILE || path.join('data', 'job-status.json')),
  jobStatusLimit: numberEnv('JOB_STATUS_LIMIT', 100),
  weatherPushChatId: process.env.WEATHER_PUSH_CHAT_ID || '',
  weatherPushTime: process.env.WEATHER_PUSH_TIME || '08:30',
  weatherPushDryRun: booleanEnv('WEATHER_PUSH_DRY_RUN', false),
  aiHotspotsChatId: process.env.AI_HOTSPOTS_CHAT_ID || '',
  aiHotspotsTime: process.env.AI_HOTSPOTS_TIME || '08:30',
  aiHotspotsDryRun: booleanEnv('AI_HOTSPOTS_DRY_RUN', false),
  allowedOpenIds: csvEnv('ALLOWED_OPEN_IDS'),
  allowedUserIds: csvEnv('ALLOWED_USER_IDS'),
  allowedChatIds: csvEnv('ALLOWED_CHAT_IDS')
};

const logDir = path.resolve(process.env.LOG_DIR || 'logs');
const logFile = path.join(logDir, 'bridge.log');
fs.mkdirSync(logDir, { recursive: true });
fs.mkdirSync(path.dirname(config.historyFile), { recursive: true });

const client = new lark.Client({
  appId: config.appId,
  appSecret: config.appSecret
});

const wsClient = new lark.WSClient({
  appId: config.appId,
  appSecret: config.appSecret,
  loggerLevel: lark.LoggerLevel.info,
  autoReconnect: true
});

let seenMessageIds;
let queue;
let taskStatusStore;

async function handleMessage(data) {
  try {
    const event = data?.event ?? data;
    const message = event?.message;
    const sender = event?.sender;

    log('info', 'received im.message.receive_v1 event', {
      messageId: message?.message_id,
      chatId: message?.chat_id,
      messageType: message?.message_type,
      senderId: sender?.sender_id
    });

    await processMessage(message, sender);
  } catch (error) {
    log('error', 'message handler failed', {
      message: error.message,
      stack: error.stack
    });
  }
}

async function processMessage(message, sender) {
  if (!message?.message_id) {
    log('warn', 'ignored event without message_id');
    return;
  }

  if (seenMessageIds.has(message.message_id)) {
    log('info', 'ignored duplicate message', { messageId: message.message_id });
    return;
  }
  seenMessageIds.add(message.message_id);

  if (!isAllowed({ message, sender })) {
    log('warn', 'ignored unauthorized sender', {
      messageId: message.message_id,
      chatId: message.chat_id,
      senderId: sender?.sender_id
    });
    return;
  }

  const text = extractText(message);
  log('info', 'extracted message text', {
    messageId: message.message_id,
    textPreview: preview(text),
    commandPrefix: config.commandPrefix
  });

  if (!text || (config.commandPrefix && !text.trim().startsWith(config.commandPrefix))) {
    log('info', 'ignored message without command prefix', {
      messageId: message.message_id,
      textPreview: preview(text)
    });
    return;
  }

  const prompt = config.commandPrefix
    ? text.trim().slice(config.commandPrefix.length).trim()
    : text.trim();
  if (!prompt) {
    await replyText(message, `Usage: ${config.commandPrefix} your task`);
    return;
  }

  if (isStatusCommand(prompt)) {
    await replyText(message, formatStatusSummary(message.chat_id));
    return;
  }

  const jobId = shortId(message.message_id);
  const position = queue.size + 1;
  log('info', 'accepted job', { jobId, position, promptPreview: preview(prompt) });
  taskStatusStore.add(message.chat_id, {
    jobId,
    status: 'queued',
    position,
    promptPreview: preview(prompt),
    messageId: message.message_id
  });
  const ackReactionId = await addAckReaction(message);

  queue.add(async () => {
    const startedAt = Date.now();
    taskStatusStore.update(message.chat_id, jobId, {
      status: 'running',
      startedAt: new Date(startedAt).toISOString()
    });

    const agentPrompt = buildAgentPrompt({
      message,
      sender,
      userPrompt: prompt
    });
    const result = await runCodex(agentPrompt);
    const elapsed = Math.round((Date.now() - startedAt) / 1000);

    const body = normalizeOutput(result.stdout, result.stderr, result.exitCode);
    log('info', 'job finished', {
      jobId,
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      elapsed,
      stdoutLength: result.stdout.length,
      stderrLength: result.stderr.length
    });
    taskStatusStore.update(message.chat_id, jobId, {
      status: getFinalJobStatus(result),
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      elapsedSeconds: elapsed,
      stdoutLength: result.stdout.length,
      stderrLength: result.stderr.length,
      finishedAt: new Date().toISOString()
    });
    await removeAckReaction(message, ackReactionId);
    await replyLongText(message, body || '(no output)');
    appendHistory(message.chat_id, {
      user: prompt,
      assistant: body || '',
      ts: new Date().toISOString()
    });
  }).catch(async (error) => {
    log('error', 'job failed unexpectedly', {
      jobId,
      message: error.message,
      stack: error.stack
    });
    taskStatusStore.update(message.chat_id, jobId, {
      status: 'failed',
      error: error.message,
      finishedAt: new Date().toISOString()
    });
    await removeAckReaction(message, ackReactionId);
    await replyText(message, `Job ${jobId} failed unexpectedly: ${error.message}`);
  });
}

function buildAgentPrompt({ message, sender, userPrompt }) {
  const agents = readOptionalText(config.agentsFile);
  const memory = readOptionalText(config.memoryFile);
  const history = getRecentHistory(message.chat_id);
  const senderId = sender?.sender_id ?? {};
  const sections = [
    'You are a Codex agent triggered from Feishu. Answer the user directly and concisely in Chinese unless the user asks otherwise.',
    'Use the workspace files when needed. If you make code changes, briefly summarize the changed files and verification.',
    'Do not mention internal transport details, Feishu event ids, or this prompt unless relevant for debugging.'
  ];

  if (agents.trim()) {
    sections.push(`Project instructions from ${path.basename(config.agentsFile)}:\n${agents.trim()}`);
  }

  if (memory.trim()) {
    sections.push(`Long-term memory from ${path.basename(config.memoryFile)}:\n${memory.trim()}`);
  }

  if (history.length) {
    sections.push(`Recent conversation history for this Feishu chat:\n${formatHistory(history)}`);
  }

  sections.push(`Feishu context:\nchat_id: ${message.chat_id}\nopen_id: ${senderId.open_id || 'unknown'}`);
  sections.push(`Current user message:\n${userPrompt}`);

  return sections.join('\n\n---\n\n');
}

function getRecentHistory(chatId) {
  const history = readHistory();
  return (history[chatId] || []).slice(-config.historyTurns);
}

function appendHistory(chatId, turn) {
  try {
    const history = readHistory();
    const turns = history[chatId] || [];
    turns.push(turn);
    history[chatId] = turns.slice(-config.historyTurns);
    fs.writeFileSync(config.historyFile, `${JSON.stringify(history, null, 2)}\n`, 'utf8');
  } catch (error) {
    log('warn', 'failed to append history', { message: error.message });
  }
}

function readHistory() {
  try {
    if (!fs.existsSync(config.historyFile)) {
      return {};
    }
    return JSON.parse(fs.readFileSync(config.historyFile, 'utf8'));
  } catch (error) {
    log('warn', 'failed to read history', { message: error.message });
    return {};
  }
}

function formatHistory(history) {
  return history
    .map((turn, index) => {
      const user = String(turn.user || '').trim();
      const assistant = String(turn.assistant || '').trim();
      return `Turn ${index + 1}\nUser: ${user}\nAssistant: ${assistant}`;
    })
    .join('\n\n');
}

function readOptionalText(filePath) {
  try {
    if (!fs.existsSync(filePath)) {
      return '';
    }
    return fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    log('warn', 'failed to read optional text file', { filePath, message: error.message });
    return '';
  }
}

function runCodex(prompt) {
  return new Promise((resolve) => {
    const args = ['exec', ...config.codexExecArgs, '-C', config.codexWorkdir, '--color', 'never', '-'];
    log('info', 'starting codex process', {
      command: config.codexCommand,
      args,
      cwd: config.codexWorkdir,
      promptLength: prompt.length,
      timeoutMs: config.codexTimeoutMs
    });

    const child = spawn(config.codexCommand, args, {
      cwd: config.codexWorkdir,
      windowsHide: true,
      shell: false
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;

    const finish = (result) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      log('warn', 'codex process timed out; terminating', {
        pid: child.pid,
        timeoutMs: config.codexTimeoutMs
      });

      terminateProcessTree(child).finally(() => {
        finish({
          exitCode: null,
          stdout,
          stderr: `${stderr}\nCodex timed out after ${config.codexTimeoutMs}ms.`.trim(),
          timedOut
        });
      });
    }, config.codexTimeoutMs);

    child.stdout?.on('data', (chunk) => {
      const text = chunk.toString();
      stdout += text;
      log('info', 'codex stdout chunk', { preview: preview(text, 500) });
    });
    child.stderr?.on('data', (chunk) => {
      const text = chunk.toString();
      stderr += text;
      log('warn', 'codex stderr chunk', { preview: preview(text, 500) });
    });
    child.stdin?.end(prompt);
    child.on('error', (error) => {
      log('error', 'codex process failed to start', { message: error.message });
      finish({ exitCode: null, stdout, stderr: `${stderr}\n${error.message}`.trim(), timedOut });
    });
    child.on('close', (exitCode) => {
      log('info', 'codex process closed', {
        exitCode,
        timedOut,
        stdoutLength: stdout.length,
        stderrLength: stderr.length
      });
      finish({
        exitCode: timedOut ? null : exitCode,
        stdout,
        stderr: timedOut ? `${stderr}\nCodex timed out after ${config.codexTimeoutMs}ms.`.trim() : stderr,
        timedOut
      });
    });
  });
}

function terminateProcessTree(child) {
  return new Promise((resolve) => {
    if (!child.pid) {
      resolve();
      return;
    }

    if (process.platform === 'win32') {
      const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        shell: false
      });
      killer.on('error', (error) => {
        log('warn', 'taskkill failed to start', { pid: child.pid, message: error.message });
        try {
          child.kill();
        } catch {}
        resolve();
      });
      killer.on('close', (exitCode) => {
        log('info', 'taskkill completed', { pid: child.pid, exitCode });
        resolve();
      });
      return;
    }

    try {
      child.kill('SIGTERM');
    } catch (error) {
      log('warn', 'failed to terminate child process', { pid: child.pid, message: error.message });
      resolve();
      return;
    }

    setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {}
      resolve();
    }, 5000).unref();
  });
}

async function replyLongText(message, text) {
  const chunks = chunkText(text, config.chunkSize);
  for (const chunk of chunks) {
    await replyText(message, chunk);
  }
}

async function replyText(message, text) {
  const content = JSON.stringify({ text });
  log('info', 'sending reply', {
    messageId: message.message_id,
    chatId: message.chat_id,
    textPreview: preview(text)
  });

  if (message.message_id) {
    try {
      await client.im.v1.message.reply({
        path: { message_id: message.message_id },
        data: {
          msg_type: 'text',
          content
        }
      });
      log('info', 'reply API succeeded', { messageId: message.message_id });
      return;
    } catch (error) {
      log('warn', 'reply API failed, falling back to create', {
        messageId: message.message_id,
        message: error.message,
        code: error.code
      });
    }
  }

  await client.im.v1.message.create({
    params: { receive_id_type: 'chat_id' },
    data: {
      receive_id: message.chat_id,
      msg_type: 'text',
      content
    }
  });
  log('info', 'create message API succeeded', { chatId: message.chat_id });
}

async function addAckReaction(message) {
  if (!config.ackEmojiType || !message.message_id) {
    return null;
  }

  try {
    const response = await client.im.v1.messageReaction.create({
      path: { message_id: message.message_id },
      data: {
        reaction_type: {
          emoji_type: config.ackEmojiType
        }
      }
    });
    const reactionId = response?.data?.reaction_id ?? response?.reaction_id ?? null;
    log('info', 'ack reaction added', {
      messageId: message.message_id,
      emojiType: config.ackEmojiType,
      reactionId
    });
    return reactionId;
  } catch (error) {
    log('warn', 'failed to add ack reaction', {
      messageId: message.message_id,
      emojiType: config.ackEmojiType,
      message: error.message,
      code: error.code
    });
    return null;
  }
}

async function removeAckReaction(message, reactionId) {
  if (!reactionId || !message.message_id) {
    return;
  }

  try {
    await client.im.v1.messageReaction.delete({
      path: {
        message_id: message.message_id,
        reaction_id: reactionId
      }
    });
    log('info', 'ack reaction removed', {
      messageId: message.message_id,
      reactionId
    });
  } catch (error) {
    log('warn', 'failed to remove ack reaction', {
      messageId: message.message_id,
      reactionId,
      message: error.message,
      code: error.code
    });
  }
}

function extractText(message) {
  if (message.message_type !== 'text') {
    return '';
  }

  try {
    const content = JSON.parse(message.content || '{}');
    return content.text || '';
  } catch {
    return '';
  }
}

function isAllowed({ message, sender }) {
  if (
    config.allowedChatIds.size === 0 &&
    config.allowedOpenIds.size === 0 &&
    config.allowedUserIds.size === 0
  ) {
    return true;
  }

  const senderId = sender?.sender_id ?? {};
  return (
    config.allowedChatIds.has(message.chat_id) ||
    config.allowedOpenIds.has(senderId.open_id) ||
    config.allowedUserIds.has(senderId.user_id)
  );
}

function normalizeOutput(stdout, stderr, exitCode) {
  if (exitCode === 0 && stdout?.trim()) {
    return stdout.trim();
  }

  const parts = [];
  if (stdout?.trim()) {
    parts.push(stdout.trim());
  }
  if (stderr?.trim()) {
    parts.push(`stderr:\n${stderr.trim()}`);
  }
  return parts.join('\n\n');
}

function getFinalJobStatus(result) {
  if (result.timedOut) {
    return 'timed_out';
  }
  return result.exitCode === 0 ? 'succeeded' : 'failed';
}

function isStatusCommand(prompt) {
  const value = prompt.trim().toLowerCase();
  return ['status', '状态', '任务状态', '执行情况', 'jobs'].includes(value);
}

function formatStatusSummary(chatId) {
  const records = taskStatusStore.recent(chatId, 5);
  if (!records.length) {
    return '最近没有任务执行记录。';
  }

  const lines = records.map((record) => {
    const elapsed = record.elapsedSeconds == null ? '' : `，耗时 ${record.elapsedSeconds}s`;
    const exitCode = record.exitCode == null ? '' : `，exit=${record.exitCode}`;
    return `- ${record.jobId}: ${formatJobStatus(record.status)}${elapsed}${exitCode}，${record.promptPreview || '(empty)'}`;
  });

  return `最近任务状态：\n${lines.join('\n')}`;
}

function formatJobStatus(status) {
  const labels = {
    queued: '排队中',
    running: '运行中',
    succeeded: '成功',
    failed: '失败',
    timed_out: '超时'
  };
  return labels[status] || status || '未知';
}

function chunkText(text, size) {
  const chunks = [];
  for (let i = 0; i < text.length; i += size) {
    chunks.push(text.slice(i, i + size));
  }
  return chunks.length ? chunks : [''];
}

function requiredEnv(name) {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required env var: ${name}`);
  }
  return value;
}

function numberEnv(name, fallback) {
  const value = process.env[name];
  if (!value) {
    return fallback;
  }

  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Invalid numeric env var: ${name}`);
  }
  return parsed;
}

function booleanEnv(name, fallback) {
  const value = process.env[name];
  if (value == null || value === '') {
    return fallback;
  }
  return ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase());
}

function csvEnv(name) {
  return new Set(
    (process.env[name] || '')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean)
  );
}

function whitespaceEnv(name, fallback) {
  const value = process.env[name];
  if (!value) {
    return fallback;
  }

  return value.split(/\s+/).map((item) => item.trim()).filter(Boolean);
}

function shortId(value) {
  return value.replace(/[^a-zA-Z0-9]/g, '').slice(-8) || Date.now().toString(36);
}

function preview(value, max = 160) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

function log(level, message, meta = undefined) {
  const line = JSON.stringify({
    ts: new Date().toISOString(),
    level,
    message,
    ...(meta ? { meta } : {})
  });
  fs.appendFileSync(logFile, `${line}\n`, 'utf8');

  const method = level === 'error' ? 'error' : level === 'warn' ? 'warn' : 'log';
  console[method](`[bridge] ${message}${meta ? ` ${JSON.stringify(meta)}` : ''}`);
}

class SerialQueue {
  constructor() {
    this.tail = Promise.resolve();
    this.size = 0;
  }

  add(task) {
    this.size += 1;
    const run = this.tail.then(task, task).finally(() => {
      this.size -= 1;
    });
    this.tail = run.catch(() => {});
    return run;
  }
}

class TTLSet {
  constructor(ttlMs) {
    this.ttlMs = ttlMs;
    this.items = new Map();
  }

  has(key) {
    this.cleanup();
    return this.items.has(key);
  }

  add(key) {
    this.cleanup();
    this.items.set(key, Date.now() + this.ttlMs);
  }

  cleanup() {
    const now = Date.now();
    for (const [key, expiresAt] of this.items) {
      if (expiresAt <= now) {
        this.items.delete(key);
      }
    }
  }
}

process.on('uncaughtException', (error) => {
  log('error', 'uncaught exception', { message: error.message, stack: error.stack });
});

process.on('unhandledRejection', (reason) => {
  const error = reason instanceof Error ? reason : new Error(String(reason));
  log('error', 'unhandled rejection', { message: error.message, stack: error.stack });
});

seenMessageIds = new TTLSet(60 * 60 * 1000);
queue = new SerialQueue();
taskStatusStore = new TaskStatusStore({
  filePath: config.jobStatusFile,
  limit: config.jobStatusLimit,
  logger: log
});

log('info', 'starting Feishu long-connection agent', {
  commandPrefix: config.commandPrefix,
  codexWorkdir: config.codexWorkdir,
  codexCommand: config.codexCommand,
  codexExecArgs: config.codexExecArgs,
  ackEmojiType: config.ackEmojiType,
  agentsFile: config.agentsFile,
  memoryFile: config.memoryFile,
  historyFile: config.historyFile,
  historyTurns: config.historyTurns,
  jobStatusFile: config.jobStatusFile,
  jobStatusLimit: config.jobStatusLimit,
  weatherPushEnabled: Boolean(config.weatherPushChatId),
  weatherPushTime: config.weatherPushTime,
  weatherPushDryRun: config.weatherPushDryRun,
  aiHotspotsEnabled: Boolean(config.aiHotspotsChatId),
  aiHotspotsTime: config.aiHotspotsTime,
  aiHotspotsDryRun: config.aiHotspotsDryRun,
  allowedOpenIds: config.allowedOpenIds.size,
  allowedUserIds: config.allowedUserIds.size,
  allowedChatIds: config.allowedChatIds.size,
  logFile
});

startWeatherScheduler({
  chatId: config.weatherPushChatId,
  time: config.weatherPushTime,
  dryRun: config.weatherPushDryRun,
  statusFile: config.jobStatusFile,
  statusLimit: config.jobStatusLimit,
  logger: log
});

startAiHotspotsScheduler({
  chatId: config.aiHotspotsChatId,
  time: config.aiHotspotsTime,
  dryRun: config.aiHotspotsDryRun,
  statusFile: config.jobStatusFile,
  statusLimit: config.jobStatusLimit,
  logger: log
});

wsClient.start({
  eventDispatcher: new lark.EventDispatcher({}).register({
    'im.message.receive_v1': handleMessage
  })
});
