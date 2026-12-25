import os from 'node:os';
import path from 'node:path';
import { startDaemonServer } from './server.js';
import { QuestStore } from './store.js';

const host = process.env.QUEST_HOST ?? '127.0.0.1';
const port = Number(process.env.QUEST_PORT ?? '4317');
const dbPath =
  process.env.QUEST_DB_PATH ?? path.join(os.homedir(), '.quest', 'quest.sqlite');

const store = new QuestStore({ dbPath, seedDemo: true });
const daemon = await startDaemonServer({ host, port, store });

console.log(`[quest-daemon] listening on ${daemon.baseUrl}`);
console.log(`[quest-daemon] sqlite db: ${dbPath}`);
console.log(`[quest-daemon] one-time web bootstrap URL: http://127.0.0.1:5173/#bootstrap=${daemon.bootstrapCode}`);
console.log(`[quest-daemon] note: /api/local-bootstrap is disabled; exchange one-time code via POST /api/local-bootstrap/exchange`);

const shutdown = async () => {
  console.log('\n[quest-daemon] shutting down...');
  await daemon.close();
  store.close();
  process.exit(0);
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
