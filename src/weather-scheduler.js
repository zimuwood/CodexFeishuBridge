import { pushWeather } from './weather-push.js';

export function startWeatherScheduler({
  chatId,
  time = '08:30',
  logger = null,
  dryRun = false,
  statusFile,
  statusLimit,
  keepAlive = true
}) {
  if (!chatId) {
    logger?.('info', 'weather scheduler disabled: missing chat id');
    return { stop() {} };
  }

  let timer = null;
  let stopped = false;

  const scheduleNext = () => {
    if (stopped) {
      return;
    }

    const nextRun = nextDailyRun(time);
    const delayMs = Math.max(1000, nextRun.getTime() - Date.now());
    logger?.('info', 'weather scheduler next run scheduled', {
      nextRun: nextRun.toISOString(),
      time,
      dryRun
    });

    timer = setTimeout(async () => {
      try {
        logger?.('info', 'weather scheduler run started', { dryRun });
        await pushWeather({
          receiveId: chatId,
          dryRun,
          statusFile,
          statusLimit
        });
        logger?.('info', 'weather scheduler run finished', { dryRun });
      } catch (error) {
        logger?.('error', 'weather scheduler run failed', {
          message: error.message,
          stack: error.stack
        });
      } finally {
        scheduleNext();
      }
    }, delayMs);
    if (!keepAlive) {
      timer.unref?.();
    }
  };

  scheduleNext();

  return {
    stop() {
      stopped = true;
      if (timer) {
        clearTimeout(timer);
      }
    }
  };
}

function nextDailyRun(time) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(time);
  if (!match) {
    throw new Error(`Invalid weather schedule time: ${time}`);
  }

  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) {
    throw new Error(`Invalid weather schedule time: ${time}`);
  }

  const next = new Date();
  next.setHours(hour, minute, 0, 0);
  if (next.getTime() <= Date.now()) {
    next.setDate(next.getDate() + 1);
  }
  return next;
}
