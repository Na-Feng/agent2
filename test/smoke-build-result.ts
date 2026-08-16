import { buildRunResultFromEvents, type AgentStreamEvent } from '../src/llm/agent';
const evts: AgentStreamEvent[] = [
  { type: 'tool_start', name: 'search_knowledge', arguments: '{"query":"x"}', callId: 'c1' },
  { type: 'text_delta', delta: '答案' },
  { type: 'tool_end', name: 'search_knowledge', result: 'ok', ok: true },
  { type: 'citations', citations: [] },
  { type: 'complete', queryId: 'q_1' },
];
const r = buildRunResultFromEvents('问题', evts, 'q_1');
console.log(JSON.stringify({ final: r.finalMessage, iterations: r.iterations, executions: r.executions.length, msgs: r.messages.length }, null, 1));
if (r.iterations !== 2 || r.executions.length !== 1 || r.finalMessage.content !== '答案') throw new Error('assert fail');
console.log('OK');
