import { runMcpStdioLoop } from './mcp-server.js';

const daemonBaseUrl = process.env.QUEST_DAEMON_URL?.trim() ?? '';
const toolToken = process.env.QUEST_TOOL_TOKEN?.trim() ?? '';

if (!daemonBaseUrl || !toolToken) {
  process.stderr.write('QUEST_DAEMON_URL and QUEST_TOOL_TOKEN are required\n');
  process.exit(1);
}

runMcpStdioLoop({
  input: process.stdin,
  output: process.stdout,
  daemonBaseUrl,
  toolToken,
});
