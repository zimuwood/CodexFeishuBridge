#!/usr/bin/env node
import 'dotenv/config';
import * as lark from '@larksuiteoapi/node-sdk';
import { pathToFileURL } from 'node:url';
import { TaskStatusStore } from './task-status-store.js';

const args = parseArgs(process.argv.slice(2));

const TITLE = '\u0041\u0049\u65f6\u4e8b\u70ed\u70b9\u548c\u0047\u0069\u0074\u0048\u0075\u0062\u70ed\u95e8\u9879\u76ee';

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`AI hotspots push failed: ${error.message}`);
    process.exitCode = 1;
  });
}

async function main() {
  if (args.help || args.h) {
    printHelp();
    return;
  }

  const dryRun = booleanArg('dryRun', false);
  const receiveId = args.chat || args.to || process.env.AI_HOTSPOTS_CHAT_ID || process.env.FEISHU_DEFAULT_RECEIVE_ID;
  if (!receiveId) {
    throw new Error('Missing target chat. Use --chat or AI_HOTSPOTS_CHAT_ID.');
  }

  await pushAiHotspots({
    receiveId,
    receiveIdType: args.receiveIdType || args['receive-id-type'] || 'chat_id',
    dryRun
  });
}

export async function pushAiHotspots({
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
  const jobId = `ai-hotspots-${formatCompactDate(new Date())}`;
  const startedAt = Date.now();

  store.add(receiveId, {
    jobId,
    status: 'running',
    promptPreview: TITLE,
    startedAt: new Date(startedAt).toISOString()
  });

  try {
    const [aiNews, githubRepos] = await Promise.all([
      fetchAiNews(),
      fetchGithubRepos()
    ]);
    const text = formatHotspots({ aiNews, githubRepos });

    if (dryRun) {
      console.log(text);
    } else {
      await sendCard({
        receiveId,
        receiveIdType,
        title: TITLE,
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

async function fetchAiNews() {
  const sinceSeconds = Math.floor((Date.now() - 48 * 60 * 60 * 1000) / 1000);
  const url = new URL('https://hn.algolia.com/api/v1/search_by_date');
  url.searchParams.set('query', 'AI');
  url.searchParams.set('tags', 'story');
  url.searchParams.set('numericFilters', `created_at_i>${sinceSeconds}`);
  url.searchParams.set('hitsPerPage', '12');

  const response = await fetch(url, {
    headers: { 'User-Agent': 'codex-feishu-bridge/0.1' }
  });
  if (!response.ok) {
    throw new Error(`HN Algolia returned ${response.status}`);
  }

  const data = await response.json();
  return (data.hits || [])
    .filter((item) => item.title && (item.url || item.story_url))
    .map((item) => ({
      title: cleanText(item.title),
      url: item.url || item.story_url,
      points: Number(item.points || 0)
    }))
    .sort((a, b) => b.points - a.points)
    .slice(0, 5);
}

async function fetchGithubRepos() {
  const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const url = new URL('https://api.github.com/search/repositories');
  url.searchParams.set('q', `stars:>100 pushed:>=${since}`);
  url.searchParams.set('sort', 'stars');
  url.searchParams.set('order', 'desc');
  url.searchParams.set('per_page', '5');

  const response = await fetch(url, {
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'codex-feishu-bridge/0.1'
    }
  });
  if (!response.ok) {
    throw new Error(`GitHub search returned ${response.status}`);
  }

  const data = await response.json();
  return (data.items || []).map((repo) => ({
    name: repo.full_name,
    url: repo.html_url,
    description: cleanText(repo.description || ''),
    stars: repo.stargazers_count,
    language: repo.language || '-'
  }));
}

function formatHotspots({ aiNews, githubRepos }) {
  const today = new Date().toLocaleDateString('zh-CN', { timeZone: 'Asia/Shanghai' });
  const lines = [
    `**${today} \u65e9\u62a5**`,
    '',
    '**\u0041\u0049\u65f6\u4e8b\u70ed\u70b9**',
    '\u6765\u6e90\uff1a\u0048\u0061\u0063\u006b\u0065\u0072 \u004e\u0065\u0077\u0073 \u0041\u006c\u0067\u006f\u006c\u0069\u0061 \u8fd1\u0034\u0038\u5c0f\u65f6\u0041\u0049\u76f8\u5173\u70ed\u5e16'
  ];

  if (aiNews.length === 0) {
    lines.push('- \u6682\u672a\u62c9\u53d6\u5230\u70ed\u70b9');
  } else {
    aiNews.forEach((item, index) => {
      lines.push(`${index + 1}. [${escapeMarkdown(item.title)}](${item.url}) - ${item.points} points`);
      lines.push(`   \u7b80\u4ecb\uff1a${escapeMarkdown(describeAiNews(item))}`);
    });
  }

  lines.push('', '**\u0047\u0069\u0074\u0048\u0075\u0062\u70ed\u95e8\u9879\u76ee**');
  lines.push('\u6765\u6e90\uff1a\u0047\u0069\u0074\u0048\u0075\u0062 \u8fd1\u0037\u5929\u6709\u66f4\u65b0\u7684\u9ad8\u661f\u9879\u76ee');

  if (githubRepos.length === 0) {
    lines.push('- \u6682\u672a\u62c9\u53d6\u5230\u70ed\u95e8\u9879\u76ee');
  } else {
    githubRepos.forEach((repo, index) => {
      lines.push(`${index + 1}. [${escapeMarkdown(repo.name)}](${repo.url}) - ${repo.stars} stars / ${repo.language}`);
      lines.push(`   \u7b80\u4ecb\uff1a${escapeMarkdown(describeGithubRepo(repo))}`);
    });
  }

  return lines.join('\n');
}

function describeAiNews(item) {
  return `\u8fd9\u662f\u8fd1\u0034\u0038\u5c0f\u65f6\u793e\u533a\u5173\u6ce8\u5ea6\u8f83\u9ad8\u7684\u0041\u0049\u76f8\u5173\u8bdd\u9898\uff0c\u4e3b\u8981\u56f4\u7ed5\u201c${item.title}\u201d\u5c55\u5f00\u3002\u53ef\u4f18\u5148\u4e86\u89e3\u5176\u6280\u672f\u52a8\u6001\u3001\u4ea7\u54c1\u53d8\u5316\u6216\u884c\u4e1a\u5f71\u54cd\u3002`;
}

function describeGithubRepo(repo) {
  if (repo.description) {
    return `${trimEndingPunctuation(repo.description)}\u3002\u8fd1\u671f\u66f4\u65b0\u6d3b\u8dc3\uff0c\u53ef\u7ed3\u5408\u661f\u6807\u6570\u548c\u4e3b\u8981\u8bed\u8a00\u5224\u65ad\u662f\u5426\u503c\u5f97\u5173\u6ce8\u3002`;
  }
  return `\u8fd9\u662f\u8fd1\u0037\u5929\u6709\u66f4\u65b0\u7684\u9ad8\u661f\u9879\u76ee\uff0c\u4e3b\u8981\u8bed\u8a00\u4e3a ${repo.language}\u3002\u53ef\u70b9\u5f00\u67e5\u770b README\u3001\u793a\u4f8b\u548c\u6700\u65b0\u63d0\u4ea4\u3002`;
}

function trimEndingPunctuation(value) {
  return cleanText(value).replace(/[.!?\u3002\uff01\uff1f]+$/u, '');
}

async function sendCard({ receiveId, receiveIdType, title, text }) {
  const client = new lark.Client({
    appId: requiredEnv('FEISHU_APP_ID'),
    appSecret: requiredEnv('FEISHU_APP_SECRET')
  });

  const card = {
    config: { wide_screen_mode: true },
    header: {
      template: 'purple',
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

function cleanText(value) {
  return String(value).replace(/\s+/g, ' ').trim();
}

function escapeMarkdown(value) {
  return cleanText(value).replace(/[[\]()]/g, '\\$&');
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
  npm run ai-hotspots-push -- --chat <chat_id> [--dry-run true]

Options:
  --chat <chat_id>
  --receive-id-type <chat_id|open_id|user_id>
  --dry-run <true|false>
`);
}
