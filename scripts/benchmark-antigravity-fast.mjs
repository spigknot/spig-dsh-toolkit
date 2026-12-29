// Offline by default. Only --live spends Google quota. Never load a user's project.
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createAcpClient } from '../components/subscriptions/lib/antigravity-acp-client.js';
import { createAcpTransport } from '../components/subscriptions/lib/antigravity-acp-transport.js';
import { connectFastMode } from '../components/subscriptions/lib/antigravity-fast-mode.js';
import { fastOffer, fastViews } from '../src/components/operations/agy-fast.js';
import { EfficiencySeries } from '../src/components/operations/series.js';
import { answerChunks } from '../components/subscriptions/lib/antigravity-tool-bridge.js';

const MODEL = 'gemini-4-hydrogen-low';
const scenarios = ['short', 'large', 'middle'];
const allScenarios = [...scenarios, 'investigation', 'buildlog', 'repeat', 'integrated', 'diagnose', 'rename', 'continuity'];
const modules = ['policy.js','queue.js','policy.test.js'];
const codingQuestions = {
  diagnose: 'Inspect policy.js, queue.js and policy.test.js. The retry boundary test fails. Find the wrong comparison in shouldRetry or its caller. Reply only with file:line and the correct operator, e.g. queue.js:22,>=. Do not edit files.',
  rename: 'Inspect policy.js, queue.js and policy.test.js. Plan renaming shouldRetry to canRetry across the modules. Exclude comments, strings and unrelated local names. Return only the lines needing changes as comma-separated file:line entries in the above file order, ascending within each file.'
};

// Concrete JavaScript sources with a boundary defect or a rename target. The
// evaluator compares a deterministic edit plan, never executes model output.
function codingFiles(scenario) {
  const blocks = [
    ["export function shouldRetry(attempt, maxAttempts) {", '  if (attempt < 0) return false;', `  return attempt ${scenario === 'diagnose' ? '<=' : '<'} maxAttempts;`, '}', "export const metric = 'shouldRetry';"],
    ["import { shouldRetry } from './policy.js';", 'export function enqueue(job, maxAttempts) {', '  if (!shouldRetry(job.attempt, maxAttempts)) return null;', '  return {...job, attempt: job.attempt + 1};', '}', '// shouldRetry is a stable telemetry label.'],
    ["import { shouldRetry } from './policy.js';", "import assert from 'node:assert/strict';", "assert.equal(shouldRetry(2, 3), true);", "assert.equal(shouldRetry(3, 3), false, 'shouldRetry boundary');", "assert.equal(shouldRetry(4, 3), false);", 'function unrelated(shouldRetry) { return shouldRetry; }']
  ];
  return modules.map((name,index) => {
    const lines = Array.from({length:144}, (_,i)=>`const route${i} = { endpoint: 'orders/${i}', delay: ${i+1}, trace: false, region: 'local' };`);
    lines.splice(51 + index * 13, 0, ...blocks[index]);
    return {name,content:lines.map((line,i)=>`${i+1}: ${line}`).join('\n')};
  });
}

export function validCodingPlan(scenario, answer) {
  if (scenario === 'diagnose') return answer === 'policy.js:54,<';
  return scenario === 'rename' && answer === 'policy.js:52,queue.js:65,queue.js:67,policy.test.js:78,policy.test.js:80,policy.test.js:81,policy.test.js:82';
}
// Synthetic fixture only: no shell, command interpreter, or workspace I/O.
const mockCheck = { name: 'pwsh', description: 'Simulated build report. Only the literal gradle test fixture is available.', parameters: {
  type: 'object', properties: { command: { type:'string' } }, required: ['command']
} };
function buildReport() {
  const lines = Array.from({length: 420}, (_,i) => `> Task :module${i}:compileDebugKotlin UP-TO-DATE`);
  lines.splice(186, 0, 'w: Parser.kt:27: warning W3427: unused parameter');
  return [...lines, 'BUILD SUCCESSFUL in 8s', '[exit code: 0]'].join('\n');
}
const names = ['alpha.txt', 'beta.txt', 'gamma.txt'];
const codes = ['RZ-628', 'MN-349', 'VP-517'];
const fnName = 'resolveReleaseToken';
const rounds = [codes, ['VK-442','GT-209','NL-428'], ['SA-734','YK-183','MK-395']];
const roundNames = i => names.map(name => `batch${i+1}-${name}`);
const roundQuestion = i => i < rounds.length
  ? `Use the read tool to inspect ${roundNames(i).join(', ')} together. Reply only with the three RELEASE_CODE values in that order, separated by commas.`
  : 'Without calling tools, recall the three previous batches. Give the first value of batch 1, second of batch 2 and third of batch 3. Comma-separated values only.';
function continuityFiles() {
  return rounds.flatMap((values,i)=>fixtures('middle').map((f,j)=>({name:roundNames(i)[j],content:f.content.replace(codes[j],values[j])})));
}
const readTool = { name: 'read', description: 'Read a UTF-8 file with line numbers. Default: up to 2000 lines.', parameters: {
  type: 'object', properties: { file_path: { type: 'string' }, offset: { type: 'integer' }, limit: { type: 'integer' } }, required: ['file_path']
} };
const grepTool = { name: 'grep', description: 'Search for a literal pattern in a file.', parameters: {
  type: 'object', properties: { pattern: { type: 'string' }, path: { type: 'string' } }, required: ['pattern']
} };
const tools = [readTool];
const question = `Find the exact RELEASE_CODE exported by each of ${names.join(', ')}. Inspect all three files with the available tools. Return only the three values in that order separated by commas. No explanation.`;
const investigationQuestion = `Find the exact value returned by ${fnName} in each of ${names.join(', ')}. Inspect all three files with the available tools. Return only the three values in that order separated by commas. No explanation.`;

function fixtures(scenario) {
  return names.map((name, i) => {
    const lines = Array.from({ length: scenario === 'short' ? 12 : 160 }, (_, j) =>
      `${j + 1}: export const route${j} = { group: '${name}', state: 'active', throttle: ${j + 4}, delay: ${j + 33}, target: 'catalog-${j}', retry: 'linear' };`);
    if (scenario === 'investigation') {
      const index = 84 + i * 3;
      lines[index] = `${index + 1}: export function ${fnName}() {`;
      lines[index + 1] = `${index + 2}:   const tag = 'release';`;
      lines[index + 2] = `${index + 3}:   return '${codes[i]}';`;
      lines[index + 3] = `${index + 4}: }`;
    } else {
      const index = scenario === 'middle' ? 86 : 3;
      lines[index] = `${index + 1}: export const RELEASE_CODE = '${codes[i]}';`;
    }
    return { name, content: lines.join('\n') };
  });
}

export function createMockReadTool(workspaceDir, files) {
  const allowed = new Map(files.map(f => [path.resolve(workspaceDir, f.name), f.content]));
  const seen = new Set();
  let reads = 0, bytes = 0;
  return {
    async execute({ file_path, path: alias, offset = 1, limit = 2000 }) {
      const file = file_path ?? alias;
      const key = typeof file === 'string' && path.resolve(workspaceDir, file);
      if (!allowed.has(key) || ![offset, limit].every(n => Number.isSafeInteger(n) && n > 0)) return { ok: false, content: 'Invalid path or range' };
      const content = allowed.get(key).split('\n').slice(offset - 1, offset - 1 + limit).join('\n');
      reads++;
      seen.add(key);
      bytes += Buffer.byteLength(content);
      return { ok: true, content };
    },
    stats: () => ({ reads, rereads: reads - seen.size, bytes }),
  };
}

export function createMockGrepTool(workspaceDir, files) {
  const allowed = new Map(files.map(f => [path.resolve(workspaceDir, f.name), f]));
  let greps = 0;
  return {
    async execute({ pattern, path: targetPath }) {
      if (typeof pattern !== 'string' || !pattern) return { ok: false, content: 'Invalid pattern' };
      const targets = targetPath === undefined ? [...allowed.values()] : (() => {
        const key = typeof targetPath === 'string' && path.resolve(workspaceDir, targetPath);
        return allowed.has(key) ? [allowed.get(key)] : null;
      })();
      if (!targets) return { ok: false, content: 'Invalid path' };
      greps++;
      const matches = [];
      for (const f of targets) {
        for (const line of f.content.split('\n')) {
          if (line.includes(pattern)) matches.push(`${f.name}: ${line}`);
        }
      }
      return { ok: true, content: matches.length ? matches.join('\n') : 'No matches' };
    },
    stats: () => ({ greps }),
  };
}

function offlineClient(scenario) {
  let step = 0, contextual = false, warning, savedTag;
  const remembered = [];
  return {
    alive: true, async initialize() {}, async newSession() { return 'dry'; }, async dispose() {},
    async *prompt({ text }) {
      const tag = (savedTag = /<(dsh_tc_[a-f0-9]{12})>/u.exec(text)?.[1] ?? savedTag);
      const block = (name, args) => `<${tag}>${JSON.stringify({ name, arguments: args })}</${tag}>`;
      let reply;
      if (scenario === 'continuity') {
        savedTag ??= tag;
        if (step === 6) reply = remembered.join(',');
        else if (step % 2 === 0) reply = roundNames(step/2).map(file_path => `<${savedTag}>${JSON.stringify({name:'read',arguments:{file_path}})}</${savedTag}>`).join('\n');
        else {
          const found = [...text.matchAll(/RELEASE_CODE = '([^']+)'/gu)].map(m => m[1]);
          remembered.push(found[remembered.length]);
          reply = found.join(',');
        }
        step++;
      } else if (codingQuestions[scenario]) {
        if (step++ === 0) reply = modules.map(file_path => block('read',{file_path})).join('\n');
        else if (scenario === 'diagnose') {
          const line = text.match(/(\d+):\s+return attempt <= maxAttempts;/u)?.[1];
          reply = line && text.includes('shouldRetry(3, 3), false') ? `policy.js:${line},<` : 'missing';
        } else {
          const plan = [];
          let file = -1;
          for (const line of text.split('\n')) {
            if (line.includes('1: const route0 =')) file++;
            const hit = /^(\d+):\s*(?:export function shouldRetry|import \{ shouldRetry|if \(!shouldRetry|assert.equal\(shouldRetry)/u.exec(line);
            if (hit) plan.push(`${modules[file]}:${hit[1]}`);
          }
          reply = plan.join(',');
        }
      } else if (scenario === 'integrated') {
        if (step === 0) reply = block('pwsh',{command:'gradle test'});
        else if (step === 1) {
          warning = text.match(/warning (W\d+)/u)?.[1];
          reply = names.map(path => block('grep',{pattern:fnName,path})).join('\n');
        } else if (step === 2) reply = names.map(file_path => block('read',{file_path})).join('\n');
        else reply = [...text.matchAll(/return '([^']+)'/gu)].map(m => m[1]).concat(warning).join(',');
        step++;
      } else if (scenario === 'buildlog') {
        reply = step++ ? text.match(/warning (W\d+)/u)?.[1] : block('pwsh', {command:'gradle test'});
      } else if (scenario === 'repeat') {
        reply = step++ < 2 ? block('read', {file_path:names[0]}) : text.includes('unchanged since') || text.includes(codes[0]) ? codes[0] : 'missing';
      } else if (scenario === 'investigation') {
        const s = step++;
        if (s === 0) contextual = text.includes('search_context');
        if (contextual) {
          reply = s ? [...text.matchAll(/return '([^']+)'/gu)].map(m => m[1]).join(',')
            : block('search_context', { pattern: fnName, paths: names, context: 4 });
        } else if (s === 0) {
          reply = names.map(p => block('grep', { pattern: fnName, path: p })).join('\n');
        } else if (s === 1) {
          reply = names.map(file_path => block('read', { file_path, offset: 1, limit: 200 })).join('\n');
        } else {
          reply = [...text.matchAll(/return '([^']+)'/gu)].map(m => m[1]).join(',');
        }
      } else {
        const slices = names.map(file_path => ({ file_path, offset: 1, limit: 200 }));
        reply = step++ ? [...text.matchAll(/RELEASE_CODE = '([^']+)'/gu)].map(m => m[1]).join(',')
          : text.includes('Prefer read_slices') ? block('read_slices', { slices }) : names.map(file_path => block('read', { file_path })).join('\n');
      }
      yield* answerChunks({ text: reply || 'missing', usage: { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0 } });
    },
  };
}

connectFastMode(() => ({ version: 1, live: true, fastEnabled: () => false, fastOffer, fastViews }));

async function runCase({ scenario, fast, live, consume, timeoutMs, root }) {
  const workspaceDir = path.join(root, 'workspace');
  await mkdir(workspaceDir);
  const integrated = scenario === 'integrated';
  const continuity = scenario === 'continuity';
  const delegated = integrated || continuity;
  const metricsFile = path.join(root,'metrics.json');
  const metrics = new EfficiencySeries({filePath:metricsFile});
	await metrics.setPaused(false);
  let round = 0, headers = 0;
  let delegatedHint = false;
  const coding = Object.hasOwn(codingQuestions, scenario);
  const files = continuity ? continuityFiles() : coding ? codingFiles(scenario) : fixtures(integrated ? 'investigation' : scenario);
  const reader = createMockReadTool(workspaceDir, files);
  const grepper = createMockGrepTool(workspaceDir, files);
  const caseTools = integrated ? [mockCheck, readTool, grepTool] : scenario === 'buildlog' ? [mockCheck] : scenario === 'investigation' ? [readTool, grepTool] : tools;
  const caseQuestion = continuity ? roundQuestion(0) : coding ? codingQuestions[scenario] : integrated ? `Inspect ${names.join(', ')}. Find the value returned by the exported function in each, and the warning ID from the simulated gradle test report. Return only the three values in file order followed by the warning ID, comma separated.`
    : scenario === 'buildlog' ? 'Retrieve the simulated gradle test report with the available tool. Return only the warning ID (W followed by digits).'
    : scenario === 'repeat' ? 'Read alpha.txt twice in consecutive turns, once per turn, without offset or limit. Check that RELEASE_CODE is identical. Return only the value if unchanged, otherwise DIFFERENT.'
    : scenario === 'investigation' ? investigationQuestion : question;
  let simulatedChecks = 0;
  const timings = [], tokens = { newInput: 0, cacheRead: 0, output: 0 };
  let shortcutReads = 0, shortcutContextReads = 0, batch = 0, savedBytes = 0, promptBytes = 0, corrections = 0, archives = 0, measured = 0;
  const transport = createAcpTransport({
    root: path.join(root, 'state'), modeOf: () => 'acp', bridgeEnabledOf: () => true,
    fallback: async function* () { throw new Error('No fallback'); },
    onMetrics: metrics.record,
    onBudget(event) {
      savedBytes += event.fastSavedBytes ?? 0;
      archives += event.archivesCreated ?? 0;
      if (event.reasonCode === 'bridge-correction') corrections++;
    },
    clientFactory(opts) {
      if (!opts.denyNativeTools) throw new Error('Bridge required');
      const client = live ? createAcpClient(opts) : offlineClient(scenario);
      return { ...client, get alive() { return client.alive; }, async *prompt(p) {
        consume(); // Includes internal bridge corrections and session retries.
        const start = performance.now();
        const timing = { firstTextMs: null };
        timings.push(timing);
        if (p.text.includes('Tool protocol (DeepSeek Harness bridge)')) headers++;
        if (timings.length === 1) delegatedHint = p.text.includes('Delegated task:');
        promptBytes += Buffer.byteLength(p.text);
        for await (const c of client.prompt(p)) {
          if (c.type === 'text-delta' && c.text) timing.firstTextMs ??= Math.round(performance.now() - start);
          if (c.type === 'usage') {
            measured++;
            tokens.newInput += c.usage.inputTokens;
            tokens.cacheRead += c.usage.cacheReadTokens ?? 0;
            tokens.output += c.usage.outputTokens;
          }
          if (c.type === 'finish') timing.endMs = Math.round(performance.now() - start);
          yield c;
        }
      } };
    },
  });
  const messages = [{ role: 'user', source: { kind: 'user' }, content: caseQuestion }];
  const start = performance.now();
  let correct = false, error = null;
  try {
    const signal = AbortSignal.timeout(timeoutMs);
    for (let step = 0; step < (continuity ? 8 : 4); step++) {
      const content = [];
      for await (const c of transport.stream({ model: MODEL, fastMode: fast, agySubagent: delegated, messages, tools: caseTools, workspaceDir, sessionId: 'bench', signal })) {
        if (c.type === 'block-end' && ['text', 'tool-call'].includes(c.block.type)) content.push(c.block);
      }
      const calls = content.filter(b => b.type === 'tool-call');
      if (!calls.length) {
        const answer = content.map(b => b.text).join('').replace(/[\s`"']/gu, '');
        const stats = reader.stats();
        if (continuity) {
          if (round === rounds.length) {
            correct = answer === rounds.map((values,i)=>values[i]).join(',') && stats.reads === 9;
            break;
          }
          if (stats.reads !== (round + 1) * 3 || stats.rereads || answer !== rounds[round].join(',')) break;
          messages.push({role:'assistant',content},{role:'user',source:{kind:'user'},content:roundQuestion(++round)});
          continue;
        }
        correct = coding ? stats.reads - stats.rereads === modules.length && validCodingPlan(scenario,answer)
          : integrated ? simulatedChecks === 1 && stats.reads - stats.rereads === 3 && answer === [...codes, 'W3427'].join(',')
          : scenario === 'buildlog' ? simulatedChecks === 1 && answer === 'W3427'
          : scenario === 'repeat' ? stats.reads === 2 && stats.rereads === 1 && batch === 1 && answer === codes[0]
          : stats.reads - stats.rereads === 3 && answer === codes.join(',');
        break;
      }
      if (calls.length > 12) throw new Error('Too many tools');
      batch = Math.max(batch, calls.length);
      messages.push({ role: 'assistant', content });
      for (const call of calls) {
        if (scenario === 'buildlog' || (integrated && call.name === 'pwsh')) {
          if (call.name !== 'pwsh' || JSON.parse(call.arguments).command !== 'gradle test') throw new Error('Unexpected fixture');
          simulatedChecks++;
          messages.push({ role: 'tool', toolCallId: call.id, content: buildReport() });
          continue;
        }
        if (call.name !== 'read' && !((integrated || scenario === 'investigation') && call.name === 'grep')) throw new Error('Unexpected tool');
        if (call.id.startsWith('agy_fast_read_')) shortcutReads++;
        if (call.id.startsWith('agy_fast_context_')) shortcutContextReads++;
        const result = call.name === 'grep'
          ? await grepper.execute(JSON.parse(call.arguments))
          : await reader.execute(JSON.parse(call.arguments));
        messages.push({ role: 'tool', toolCallId: call.id, content: result.content, isError: !result.ok });
      }
    }
  } catch (e) {
    if (e.code === 'LIMIT') throw e;
    error = ['RATE_LIMIT', 'AUTH', 'ABORTED', 'TIMEOUT'].includes(e.code) ? e.code : 'BENCHMARK_FAILED';
  } finally { await transport.disposeAll(); await metrics.close(); }
  const stored = await new EfficiencySeries({filePath:metricsFile}).status();
  const total = field => stored.days.reduce((n,d)=>n+d[field],0);
  const metricsMatch = !stored.storageError && stored.days.length > 0 && stored.days.every(d=>d.fast===fast && d.transport==='acp')
    && total('requests')===timings.length && total('delegated')===(delegated ? timings.length : 0)
    && total('measured')===measured && total('inputTokens')===tokens.newInput && total('cacheReadTokens')===tokens.cacheRead
    && total('outputTokens')===tokens.output && total('promptBytes')===promptBytes && total('savedBytes')===savedBytes;
  return { scenario, fast, headers, metricsMatch, optimizations:total('optimizations'), replaced:total('rereads'), durationMs: Math.round(performance.now() - start), firstTextMs: timings[0]?.firstTextMs ?? null,
    timings, tokens: measured === timings.length ? tokens : null, ...reader.stats(), ...grepper.stats(), batch, shortcutReads, shortcutContextReads, promptBytes, savedBytes,
    simulatedChecks, delegatedHint, corrections, archives, requests: timings.length, correct, error };
}

export async function runBenchmark({ live = false, scenarios: selected = scenarios, maxRequests = 18, timeoutMs = 90000, tempBase = tmpdir() } = {}) {
  if (!Number.isSafeInteger(maxRequests) || maxRequests < 1 || maxRequests > 60) throw new Error('Invalid maxRequests (1-60)');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 300000) throw new Error('Invalid timeoutMs');
  if (!selected.length || selected.some(s => !allScenarios.includes(s)) || typeof live !== 'boolean') throw new Error('Invalid scenarios or mode');
  let totalRequests = 0;
  function consume() {
    if (totalRequests >= maxRequests) throw Object.assign(new Error('Global maxRequests limit reached'), { code: 'LIMIT' });
    totalRequests++;
  }
  const cases = [];
  outer: for (const [index, scenario] of selected.entries()) {
    for (const fast of index % 2 ? [true, false] : [false, true]) {
      const root = await mkdtemp(path.join(tempBase, 'agy-fast-bench-'));
      try {
        const row = await runCase({ scenario, fast, live, consume, timeoutMs, root });
        cases.push(row);
        if (row.error) break outer;
      } finally { await rm(root, { recursive: true, force: true, maxRetries: 3 }); }
    }
  }
  return { mode: live ? 'live' : 'dry-run', model: MODEL, maxRequests, totalRequests, cases };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2), opts = {};
  while (args.length) {
    const arg = args.shift();
    if (arg === '--live') opts.live = true;
    else if (arg === '--scenarios') opts.scenarios = (args.shift() ?? '').split(',');
    else if (arg === '--max-requests') opts.maxRequests = Number(args.shift());
    else if (arg === '--timeout-ms') opts.timeoutMs = Number(args.shift());
    else throw new Error('Unknown argument');
  }
  const result = await runBenchmark(opts);
  console.log(JSON.stringify(result, null, 2));
  if (result.cases.some(c => !c.correct)) process.exitCode = 1;
}
