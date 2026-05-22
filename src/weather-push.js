#!/usr/bin/env node
import 'dotenv/config';
import * as lark from '@larksuiteoapi/node-sdk';
import { pathToFileURL } from 'node:url';
import { TaskStatusStore } from './task-status-store.js';

const args = parseArgs(process.argv.slice(2));

const DAGANG = {
  name: '镇江大港区',
  latitude: 32.18,
  longitude: 119.68
};

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`Weather push failed: ${error.message}`);
    process.exitCode = 1;
  });
}

async function main() {
  if (args.help || args.h) {
    printHelp();
    return;
  }

  const dryRun = booleanArg('dryRun', false);
  const receiveId = args.chat || args.to || process.env.WEATHER_PUSH_CHAT_ID || process.env.FEISHU_DEFAULT_RECEIVE_ID;
  if (!receiveId) {
    throw new Error('Missing target chat. Use --chat or WEATHER_PUSH_CHAT_ID.');
  }

  await pushWeather({
    receiveId,
    receiveIdType: args.receiveIdType || args['receive-id-type'] || 'chat_id',
    dryRun
  });
}

export async function pushWeather({
  receiveId,
  receiveIdType = 'chat_id',
  dryRun = false,
  statusFile = process.env.JOB_STATUS_FILE || 'data/job-status.json',
  statusLimit = numberEnv('JOB_STATUS_LIMIT', 100)
}) {
  const store = new TaskStatusStore({
    filePath: statusFile,
    limit: statusLimit
  });
  const jobId = `weather-${formatCompactDate(new Date())}`;
  const startedAt = Date.now();

  store.add(receiveId, {
    jobId,
    status: 'running',
    promptPreview: `${DAGANG.name}未来三天天气推送`,
    startedAt: new Date(startedAt).toISOString()
  });

  try {
    const forecast = await fetchForecast();
    const text = formatForecast(forecast);

    if (dryRun) {
      console.log(text);
    } else {
      await sendCard({
        receiveId,
        receiveIdType,
        title: `${DAGANG.name}未来三天天气`,
        text
      });
    }

    store.update(receiveId, jobId, {
      status: 'succeeded',
      elapsedSeconds: Math.round((Date.now() - startedAt) / 1000),
      dryRun,
      finishedAt: new Date().toISOString()
    });
  } catch (error) {
    store.update(receiveId, jobId, {
      status: 'failed',
      error: error.message,
      elapsedSeconds: Math.round((Date.now() - startedAt) / 1000),
      dryRun,
      finishedAt: new Date().toISOString()
    });
    throw error;
  }
}

async function fetchForecast() {
  const url = new URL('https://api.open-meteo.com/v1/forecast');
  url.searchParams.set('latitude', String(DAGANG.latitude));
  url.searchParams.set('longitude', String(DAGANG.longitude));
  url.searchParams.set('daily', [
    'weather_code',
    'temperature_2m_max',
    'temperature_2m_min',
    'precipitation_probability_max',
    'wind_speed_10m_max'
  ].join(','));
  url.searchParams.set('timezone', 'Asia/Shanghai');
  url.searchParams.set('forecast_days', '3');

  const response = await fetchWithRetry(url);
  if (!response.ok) {
    throw new Error(`weather API returned ${response.status}`);
  }

  const data = await response.json();
  if (!data?.daily?.time?.length) {
    throw new Error('weather API returned empty forecast');
  }
  return data.daily;
}

async function fetchWithRetry(url, attempts = 3) {
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetch(url);
      if (response.ok || !isRetriableStatus(response.status) || attempt === attempts) {
        return response;
      }
      lastError = new Error(`weather API returned ${response.status}`);
    } catch (error) {
      lastError = error;
      if (attempt === attempts) {
        throw error;
      }
    }
    await sleep(1000 * attempt);
  }
  throw lastError || new Error('weather API request failed');
}

function isRetriableStatus(status) {
  return status === 429 || status >= 500;
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function formatForecast(daily) {
  const lines = ['数据源：Open-Meteo'];
  for (let index = 0; index < daily.time.length; index += 1) {
    const date = daily.time[index];
    const weather = weatherText(daily.weather_code[index]);
    const min = round(daily.temperature_2m_min[index]);
    const max = round(daily.temperature_2m_max[index]);
    const rain = daily.precipitation_probability_max[index];
    const wind = round(daily.wind_speed_10m_max[index]);
    lines.push(`**${date}**：${weather}，${min}-${max}℃，降水概率 ${rain ?? '-'}%，最大风速 ${wind} km/h`);
  }
  return lines.join('\n');
}

function weatherText(code) {
  const labels = {
    0: '晴',
    1: '大部晴朗',
    2: '多云',
    3: '阴',
    45: '雾',
    48: '雾凇',
    51: '小毛毛雨',
    53: '毛毛雨',
    55: '较强毛毛雨',
    56: '冻毛毛雨',
    57: '较强冻毛毛雨',
    61: '小雨',
    63: '中雨',
    65: '大雨',
    66: '冻雨',
    67: '强冻雨',
    71: '小雪',
    73: '中雪',
    75: '大雪',
    77: '雪粒',
    80: '阵雨',
    81: '较强阵雨',
    82: '强阵雨',
    85: '阵雪',
    86: '强阵雪',
    95: '雷雨',
    96: '雷雨伴冰雹',
    99: '强雷雨伴冰雹'
  };
  return labels[code] || `天气代码 ${code}`;
}

async function sendCard({ receiveId, receiveIdType, title, text }) {
  const client = new lark.Client({
    appId: requiredEnv('FEISHU_APP_ID'),
    appSecret: requiredEnv('FEISHU_APP_SECRET')
  });

  const card = {
    config: { wide_screen_mode: true },
    header: {
      template: 'blue',
      title: {
        tag: 'plain_text',
        content: title
      }
    },
    elements: [
      {
        tag: 'div',
        text: {
          tag: 'lark_md',
          content: text
        }
      }
    ]
  };

  await client.im.v1.message.create({
    params: { receive_id_type: receiveIdType },
    data: {
      receive_id: receiveId,
      msg_type: 'interactive',
      content: JSON.stringify(card)
    }
  });
}

function parseArgs(argv) {
  const parsed = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith('--')) {
      parsed._ = parsed._ || [];
      parsed._.push(token);
      continue;
    }

    const [rawName, inlineValue] = token.slice(2).split(/=(.*)/s, 2);
    const name = rawName.replace(/-([a-z])/g, (_, char) => char.toUpperCase());
    const next = argv[index + 1];
    if (inlineValue !== undefined) {
      parsed[name] = inlineValue;
    } else if (next && !next.startsWith('--')) {
      parsed[name] = next;
      index += 1;
    } else {
      parsed[name] = true;
    }
  }
  return parsed;
}

function booleanArg(name, fallback) {
  const kebabName = name.replace(/[A-Z]/g, (char) => `-${char.toLowerCase()}`);
  const value = args[name] ?? args[kebabName];
  if (value == null) {
    return fallback;
  }
  if (value === true) {
    return true;
  }
  return ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase());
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

function requiredEnv(name) {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required env var: ${name}`);
  }
  return value;
}

function round(value) {
  return Number.isFinite(Number(value)) ? Math.round(Number(value)) : '-';
}

function formatCompactDate(date) {
  const pad = (value) => String(value).padStart(2, '0');
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds())
  ].join('');
}

function printHelp() {
  console.log(`Usage:
  npm run weather-push -- --chat <chat_id> [--dry-run true]

Options:
  --chat <chat_id>
  --receive-id-type <chat_id|open_id|user_id>
  --dry-run <true|false>
`);
}
