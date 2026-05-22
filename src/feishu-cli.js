#!/usr/bin/env node
import 'dotenv/config';
import * as lark from '@larksuiteoapi/node-sdk';

const command = process.argv[2];
const args = parseArgs(process.argv.slice(3));

main().catch((error) => {
  const code = error?.code ? ` (${error.code})` : '';
  console.error(`Feishu CLI failed${code}: ${error.message}`);
  process.exitCode = 1;
});

async function main() {
  if (!command || command === 'help' || command === '--help' || command === '-h' || args.help || args.h) {
    printHelp();
    return;
  }

  const client = createClient();

  switch (command) {
    case 'check':
      checkConfig();
      console.log('Feishu CLI config OK.');
      return;
    case 'send':
      await sendMessage(client);
      return;
    case 'send-card':
      await sendCard(client);
      return;
    case 'reply':
      await replyMessage(client);
      return;
    case 'get-message':
      await getMessage(client);
      return;
    default:
      throw new Error(`Unknown command: ${command}`);
  }
}

function createClient() {
  return new lark.Client({
    appId: requiredEnv('FEISHU_APP_ID'),
    appSecret: requiredEnv('FEISHU_APP_SECRET')
  });
}

function checkConfig() {
  requiredEnv('FEISHU_APP_ID');
  requiredEnv('FEISHU_APP_SECRET');
}

async function sendMessage(client) {
  const receiveId = args.to || args.chat || args.openId || args.userId || process.env.FEISHU_DEFAULT_RECEIVE_ID;
  if (!receiveId) {
    throw new Error('Missing recipient. Use --chat, --open-id, --user-id, --to, or FEISHU_DEFAULT_RECEIVE_ID.');
  }

  const receiveIdType =
    args.receiveIdType ||
    args['receive-id-type'] ||
    inferReceiveIdType(args) ||
    process.env.FEISHU_DEFAULT_RECEIVE_ID_TYPE ||
    'chat_id';
  const text = requiredArg('text');

  const response = await client.im.v1.message.create({
    params: { receive_id_type: receiveIdType },
    data: {
      receive_id: receiveId,
      msg_type: 'text',
      content: JSON.stringify({ text })
    }
  });

  printResult(response);
}

async function sendCard(client) {
  const receiveId = getReceiveId();
  const receiveIdType = getReceiveIdType();
  const title = args.title || 'Codex 卡片';
  const text = requiredArg('text');

  const card = {
    config: {
      wide_screen_mode: true
    },
    header: {
      template: args.template || 'blue',
      title: {
        tag: 'plain_text',
        content: String(title)
      }
    },
    elements: [
      {
        tag: 'div',
        text: {
          tag: 'lark_md',
          content: String(text)
        }
      }
    ]
  };

  const response = await client.im.v1.message.create({
    params: { receive_id_type: receiveIdType },
    data: {
      receive_id: receiveId,
      msg_type: 'interactive',
      content: JSON.stringify(card)
    }
  });

  printResult(response);
}

async function replyMessage(client) {
  const messageId = requiredArg('message');
  const text = requiredArg('text');

  const response = await client.im.v1.message.reply({
    path: { message_id: messageId },
    data: {
      msg_type: 'text',
      content: JSON.stringify({ text })
    }
  });

  printResult(response);
}

async function getMessage(client) {
  const messageId = requiredArg('message');
  const response = await client.im.v1.message.get({
    path: { message_id: messageId },
    params: {
      user_id_type: args.userIdType || args['user-id-type'] || 'open_id'
    }
  });

  printResult(response);
}

function getReceiveId() {
  const receiveId = args.to || args.chat || args.openId || args.userId || process.env.FEISHU_DEFAULT_RECEIVE_ID;
  if (!receiveId) {
    throw new Error('Missing recipient. Use --chat, --open-id, --user-id, --to, or FEISHU_DEFAULT_RECEIVE_ID.');
  }
  return receiveId;
}

function getReceiveIdType() {
  return (
    args.receiveIdType ||
    args['receive-id-type'] ||
    inferReceiveIdType(args) ||
    process.env.FEISHU_DEFAULT_RECEIVE_ID_TYPE ||
    'chat_id'
  );
}

function inferReceiveIdType(parsedArgs) {
  if (parsedArgs.chat) {
    return 'chat_id';
  }
  if (parsedArgs.openId || parsedArgs['open-id']) {
    return 'open_id';
  }
  if (parsedArgs.userId || parsedArgs['user-id']) {
    return 'user_id';
  }
  return null;
}

function requiredEnv(name) {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required env var: ${name}`);
  }
  return value;
}

function requiredArg(name) {
  const value = args[name] || args[toKebabCase(name)];
  if (!value) {
    throw new Error(`Missing required argument: --${toKebabCase(name)}`);
  }
  return String(value);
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
    const name = toCamelCase(rawName);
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

function toCamelCase(value) {
  return value.replace(/-([a-z])/g, (_, char) => char.toUpperCase());
}

function toKebabCase(value) {
  return value.replace(/[A-Z]/g, (char) => `-${char.toLowerCase()}`);
}

function printResult(response) {
  const data = response?.data ?? response;
  console.log(JSON.stringify(data, null, 2));
}

function printHelp() {
  console.log(`Usage:
  npm run feishu -- check
  npm run feishu -- send --chat <chat_id> --text <text>
  npm run feishu -- send --open-id <open_id> --text <text>
  npm run feishu -- send-card --chat <chat_id> --title <title> --text <markdown>
  npm run feishu -- reply --message <message_id> --text <text>
  npm run feishu -- get-message --message <message_id>

Options:
  --receive-id-type <chat_id|open_id|user_id|union_id|email>
  --user-id-type <open_id|user_id|union_id>
  --template <blue|wathet|turquoise|green|yellow|orange|red|carmine|violet|purple|indigo|grey>
`);
}
