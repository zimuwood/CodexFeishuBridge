import fs from 'node:fs';
import path from 'node:path';

export class TaskStatusStore {
  constructor({ filePath, limit = 100, logger = null }) {
    this.filePath = filePath;
    this.limit = limit;
    this.logger = logger;
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
  }

  add(chatId, record) {
    const state = this.read();
    const records = state[chatId] || [];
    records.push({
      ...record,
      createdAt: record.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });
    state[chatId] = records.slice(-this.limit);
    this.write(state);
  }

  update(chatId, jobId, patch) {
    const state = this.read();
    const records = state[chatId] || [];
    const index = records.findIndex((record) => record.jobId === jobId);
    if (index === -1) {
      return;
    }

    records[index] = {
      ...records[index],
      ...patch,
      updatedAt: new Date().toISOString()
    };
    state[chatId] = records.slice(-this.limit);
    this.write(state);
  }

  recent(chatId, count = 5) {
    const state = this.read();
    return (state[chatId] || []).slice(-count).reverse();
  }

  read() {
    try {
      if (!fs.existsSync(this.filePath)) {
        return {};
      }
      return JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
    } catch (error) {
      this.logger?.('warn', 'failed to read task status file', { message: error.message });
      return {};
    }
  }

  write(state) {
    try {
      fs.writeFileSync(this.filePath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
    } catch (error) {
      this.logger?.('warn', 'failed to write task status file', { message: error.message });
    }
  }
}

