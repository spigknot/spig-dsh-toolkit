import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile, realpath, lstat } from 'node:fs/promises';
import path from 'node:path';
import { ACP_DENIED_ANSWER, createAcpClient } from './antigravity-acp-client.js';
import { deliverAcpContext } from './antigravity-context-delivery.js';
import { projectFastResults, projectFastAcpDelta } from './antigravity-fast-mode.js';
import { AGY_TEXT_LIMITS, measureAgyText } from './antigravity-budget.js';
import { beginBudgetOperation, emitAgyBudget, noopBudget, recordAgyPrompt } from './antigravity-budget-metrics.js';
import { agyBridgeFor, agyRouteFix, agyToolBridge, agyTransport, fastModeForRequest, AGY_PROMPT_TOO_LARGE, AgyCliError, buildPrompt, createAgy, finalPrompt, MAX_AGY_PROMPT_BYTES, runAgy, splitPrompt } from './antigravity-cli-local.js';
import { answerChunks, canonicalAnswer, deniedNativeToolFeedback, invalidCallFeedback, noteInvalidCalls, parseToolBridgeOutput } from './antigravity-tool-bridge.js';
import { assessPublicAnswer, savePublicAnswerIfNeeded } from './antigravity-answer-backup.js';
import { streamCliResult } from './antigravity-cli-adapter.js';

const STATE_VERSION = 1;
const FALLBACK_CODES = new Set(['ACP_TRANSPORT', 'TIMEOUT']);
// Stages where recreating a fresh ACP session can recover from a broken/timed-out process.
const SESSION_RETRY_STAGES = new Set(['session/load', 'session/new', 'session/prompt']);

function measureCliPromptBytes(options) {
  try {
    const bridge = agyBridgeFor(options);
    const { messages } = projectFastResults(options.messages ?? [], bridge);
    const prompt = finalPrompt(buildPrompt({ ...options, messages }, bridge), agyRouteFix(), bridge?.header);
    return measureAgyText(prompt, 'stream-json').textBytes;
  } catch {
    return undefined;
  }
}
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

// Compare request content and provenance, not transient IDs assigned when the
// request becomes part of the durable session. Keep exact order and role.
function fingerprint(messages, system) {
  const hash = createHash('sha256');
  hash.update(JSON.stringify(system ?? '') + '\n');
  for (const m of messages) {
    hash.update(JSON.stringify([m.role, m.source?.kind ?? (m.role === 'user' ? 'user' : null), m.content, m.toolCallId]) + '\n');
  }
  return hash.digest('hex');
}

// The answer as this transport produced it: text, plus each bridged tool
// call's name and arguments (ids are DSH's to keep, not part of the match).
function assistantText(message) {
  if (message?.role !== 'assistant') return undefined;
  return canonicalAnswer(message.content);
}

/**
 * DSH tool bridge over ACP: buffer one answer, then re-emit it as text plus
 * DSH tool calls. Nothing is yielded before the answer is complete, so the
 * raw tagged blocks never reach the person and a pre-answer failure can still
 * fall back. Errors and cancellations pass through unchanged.
 */
async function* bridged(source, bridge, retry, limitBytes, budget) {
  const collectOne = async (stream) => {
    const buffered = [];
    let text = '', reasoning = '';
    for await (const chunk of stream) {
      if (chunk.type === 'finish' && chunk.reason?.kind !== 'error' && chunk.reason?.kind !== 'aborted') {
        return { done: true, buffered, text, reasoning, usage: buffered.find(c => c.type === 'usage')?.usage };
      }
      buffered.push(chunk);
      if (chunk.type === 'text-delta') text += chunk.text;
      if (chunk.type === 'reasoning-delta') reasoning += chunk.text;
      if (chunk.type === 'finish') return { done: false, buffered };
    }
    return { done: false, buffered };
  };
  let turn = await collectOne(source);
  if (!turn.done) { yield* turn.buffered; return; }
  let parsed = parseToolBridgeOutput(turn.text, bridge.tag, new Set(bridge.names), bridge.fast);
  if (retry && (turn.text === ACP_DENIED_ANSWER || (parsed.calls.length === 0 && parsed.invalid.length > 0))) {
    const feedback = turn.text === ACP_DENIED_ANSWER
      ? deniedNativeToolFeedback(bridge.tag)
      : invalidCallFeedback(bridge.tag, parsed.invalid, limitBytes);
    if (feedback === undefined) {
      try {
        if (budget?.onBudget) {
          const { onBudget, requestCorrelation, retryAttempt = 0, startedAt = Date.now(), limitBytes: acpLimit = limitBytes } = budget;
          emitAgyBudget(onBudget, { transport: 'acp', stage: 'session/prompt', outcome: 'rejected', reasonCode: 'budget-over-limit',
            limitBytes: acpLimit, retryAttempt, startedAt, requestCorrelation });
        }
      } catch {}
      throw new AgyCliError('Antigravity ACP corrective prompt cannot fit; no retry was sent.', 'INVALID_REQUEST', { reason: 'budget' });
    }
    budget?.onCorrection?.();
    const second = await collectOne(retry(feedback));
    if (!second.done) { yield* second.buffered; return; }
    if (second.text.trim()) {
      turn = second;
      parsed = parseToolBridgeOutput(second.text, bridge.tag, new Set(bridge.names), bridge.fast);
    }
  }
  yield* answerChunks({text: noteInvalidCalls(parsed.text, parsed.invalid), calls: parsed.calls, usage: turn.usage, reasoning: turn.reasoning});
}

function matches(entry, options, workspaceDir, bridgeKey) {
  const messages = options.messages ?? [];
  return entry && entry.model === options.model && entry.workspaceDir === workspaceDir &&
    (entry.bridgeKey ?? null) === bridgeKey &&
    entry.effort === (options.reasoningEffort ?? null) && Number.isSafeInteger(entry.syncedCount) &&
    entry.syncedCount > 0 && entry.syncedCount < messages.length - 1 &&
    entry.lastFingerprint === fingerprint(messages.slice(0, entry.syncedCount), options.system) &&
    typeof assistantText(messages[entry.syncedCount]) === 'string' &&
    entry.answerFingerprint === digest(assistantText(messages[entry.syncedCount])) &&
    !messages.slice(entry.syncedCount + 1).some(m => m.role === 'assistant');
}

async function ensureDir(dir) {
  await mkdir(dir, {recursive:true, mode:0o700});
  const stat = await lstat(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('ACP private directory is not a real directory');
}

async function atomicWrite(file, obj) {
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(obj), {mode:0o600, flag:'wx'});
    await rename(temp, file);
  } finally { await unlink(temp).catch(() => {}); }
}

// The installed ACP does not accept --settings. Use the tested isolated config
// and mandatory permission callback. No workspace config, credentials, or
// personal settings are copied into it. Never run in auto/accept-edits mode.
async function preparePolicy(root, key, { denyNativeTools = false } = {}) {
  await ensureDir(root);
  const privateDir = path.join(root, key);
  await ensureDir(privateDir);
  const contextDir = path.join(privateDir, 'context');
  const stateDir = path.join(privateDir, 'gemini');
  await ensureDir(contextDir);
  await ensureDir(stateDir);
  const agyDir = path.join(stateDir, 'antigravity-cli');
  const profileDir = path.join(agyDir, 'spig-acp');
  await ensureDir(agyDir);
  await ensureDir(profileDir);
  const permissions = denyNativeTools
    ? { allow: [], deny: ['read_file(*)', 'write_file(*)', 'command(*)', 'execute_url(*)', 'download_url(*)', 'mcp(*)', 'read_url(*)'] }
    : { allow: ['read_file(*)'], deny: ['write_file(*)', 'command(*)', 'execute_url(*)', 'download_url(*)', 'mcp(*)', 'read_url(*)'] };
  await atomicWrite(path.join(profileDir, 'settings.json'), { toolPermission: 'strict', permissions });
  return {contextDir,stateDir};
}

export function createAcpTransport({
  root, modeOf = agyTransport, bridgeEnabledOf = agyToolBridge, onWarn, clientFactory = createAcpClient,
  onBudget = noopBudget, onMetrics, fallback, idleTimeoutMs = 10 * 60_000,
  startupTimeoutMs, turnTimeoutMs, maxProcesses = 8, limitBytes = AGY_TEXT_LIMITS.acp
}) {
  measureAgyText('', 'acp', limitBytes);
  if (!path.isAbsolute(root)) throw new TypeError('ACP storage path must be absolute');
  const bindingsFile = path.join(root, 'agy-acp-sessions.json');
  const live = new Map(), active = new Set(), cliRetries = new Map();
  const requestKey = options => { try { return digest(splitPrompt(options).requests); } catch { return undefined; } };
  // Share the default transport only when no sink is configured. Never put a
  // caller-owned observer in the process-wide runAgy singleton.
  let cli;
  const streamCli = fallback ?? (options => streamCliResult(onBudget === noopBudget && !onMetrics ? runAgy : (cli ??= createAgy({onBudget,onMetrics})).run, options));
  async function* streamFallback(options, key) {
    try { yield* streamCli(options); }
    catch (error) {
      if (error?.code === AGY_PROMPT_TOO_LARGE && key !== undefined) {
        const request = requestKey(options);
        if (request !== undefined) {
          if (cliRetries.size >= 256) cliRetries.delete(cliRetries.keys().next().value);
          cliRetries.set(key, {request, expires:Date.now()+10*60_000});
        }
      }
      throw error;
    }
  }
  let bindings, loading, writes = Promise.resolve(), stopped = false, generation = 0;
  function warn(message) { try { onWarn?.(message); } catch {} }
  async function store() {
    loading ??= (async () => {
      bindings = new Map();
      try {
        const data = JSON.parse(await readFile(bindingsFile, 'utf8'));
        if (data.version === STATE_VERSION && data.entries && typeof data.entries === 'object') {
          for (const [key, entry] of Object.entries(data.entries)) {
            if (/^[a-f\d]{64}$/u.test(key) && typeof entry?.agySessionId === 'string' && typeof entry?.lastFingerprint === 'string') bindings.set(key, entry);
          }
        }
      } catch (err) { if (err.code !== 'ENOENT') warn('Antigravity ACP binding could not be read; rebuilding from DSH history'); }
    })();
    await loading;
    return bindings;
  }
  async function save() {
    writes = writes.then(async () => {
      try { await atomicWrite(bindingsFile, {version:STATE_VERSION,entries:Object.fromEntries(bindings)}); }
      catch { warn('Antigravity ACP binding could not be saved'); }
    });
    await writes;
  }
  function close(key) {
    const rec = live.get(key);
    if (!rec) return Promise.resolve();
    live.delete(key);
    clearTimeout(rec.timer);
    return Promise.resolve(rec.client.dispose()).catch(() => {});
  }
  function closeLive() {
    ++generation;
    return Promise.all([...live.keys()].map(close));
  }
  async function disposeAll() {
    stopped = true;
    await closeLive();
    await writes;
  }
  function scheduleIdle(key, rec) {
    if (live.get(key) !== rec) return;
    rec.timer = setTimeout(() => { void close(key); }, idleTimeoutMs);
    rec.timer.unref?.();
  }
  async function streamWorkspace(dir) {
    if (typeof dir !== 'string' || !path.isAbsolute(dir)) return null;
    try { return await realpath(dir); } catch { return null; }
  }
  async function* stream(options) {
    const startedAt = Date.now();
    const operation = beginBudgetOperation(options);
    options = { ...options, budgetOperation: operation, fastMode: fastModeForRequest(options) };
    const { requestCorrelation } = operation;
    const routeBudget = (outcome, reasonCode, retryAttempt = operation.retryAttempt) => emitAgyBudget(onBudget, { transport: 'stream-json',
      stage: 'routing', outcome, reasonCode, limitBytes: MAX_AGY_PROMPT_BYTES, startedAt, retryAttempt, requestCorrelation });
    // DSH conversation turns have no purpose tag. Auxiliary calls (including
    // explicit/native compaction) must never enter a user's ACP trajectory.
    if (options.purpose !== undefined || !options.sessionId) {
      routeBudget('bypass', 'auxiliary');
      yield* streamCli(options);
      return;
    }
    const key = digest(String(options.sessionId));
    if (stopped || modeOf() !== 'acp') {
      routeBudget('bypass', 'route-disabled');
      yield* streamFallback(options,key);
      return;
    }
    if (options.signal?.aborted) throw new AgyCliError('Antigravity ACP request cancelled', 'ABORTED');
    const retry = cliRetries.get(key);
    if (retry) {
      cliRetries.delete(key);
      if (retry.expires >= Date.now() && retry.request === requestKey(options)) {
        // The legacy route hint is not proof of a DSH recovery handoff.
        routeBudget('retry', 'fallback-retry');
        yield* streamFallback(options,key);
        return;
      }
    }
    if (active.has(key)) throw new AgyCliError('Antigravity ACP already has an active turn for this session', 'INVALID_REQUEST');
    active.add(key);
    const epoch = generation;
    let emitted = false, committed = false, fallbackDecision, rec, broken, entry;
    let stage = 'binding-store';
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const forceRebuild = attempt > 0;
        const startedAt = Date.now();
        let retryAttempt = operation.retryAttempt;
        let incremental = false;
        rec = undefined;
        broken = undefined;
        stage = 'binding-store';
        try {
          const map = await store();
          stage = 'session-setup';
          const workspaceDir = await streamWorkspace(options.workspaceDir);
          const assertCurrent = () => {
            if (options.signal?.aborted) throw new AgyCliError('Antigravity ACP request cancelled', 'ABORTED');
            if (stopped || generation !== epoch || modeOf() !== 'acp') throw new AgyCliError('Antigravity ACP transport changed during the turn', 'ACP_TRANSPORT');
          };
          assertCurrent();
          entry = forceRebuild ? undefined : map.get(key);
          // The bridge header lives in the agy session: a different tag or catalog
          // means a different session. Reuse the persisted tag after a restart.
          const bridge = agyBridgeFor(options, {enabled: bridgeEnabledOf() !== false, tag: entry?.bridgeTag});
          const bridgeKey = bridge === undefined ? null : digest([bridge.tag, bridge.header]);
          incremental = !forceRebuild && Boolean(matches(entry, options, workspaceDir, bridgeKey));
          rec = live.get(key);
          if (rec && (!rec.client.alive || !incremental)) { await close(key); rec = undefined; }
          if (!rec) {
            const denyNativeTools = bridge !== undefined;
            let dirs;
            try { dirs = await preparePolicy(root, key, { denyNativeTools }); }
            catch { throw new AgyCliError('Antigravity ACP private policy could not be prepared', 'ACP_TRANSPORT'); }
            assertCurrent();
            if (live.size >= maxProcesses) {
              const idle = [...live.keys()].find(id => !active.has(id));
              if (!idle) throw new AgyCliError('Antigravity ACP process limit is in use', 'ACP_TRANSPORT');
              await close(idle);
              assertCurrent();
            }
            const client = clientFactory({...dirs,workspaceDir,startupTimeoutMs,turnTimeoutMs,denyNativeTools,onWarn:warn,limitBytes});
            rec = {client,...dirs,denyNativeTools};
            live.set(key,rec);
            stage = 'initialize';
            await client.initialize(options.signal);
            if (incremental) {
              stage = 'session/load';
              const hasReplayProof = Number.isInteger(entry.committedTurns) && entry.committedTurns > 0
                && typeof entry.lastReplayAnswerDigest === 'string' && entry.lastReplayAnswerDigest.length > 0;
              incremental = hasReplayProof
                ? await client.loadSession({
                    sessionId: entry.agySessionId,
                    model: options.model,
                    signal: options.signal,
                    expectedTurns: entry.committedTurns,
                    expectedLastAnswerDigest: entry.lastReplayAnswerDigest,
                  })
                : false;
              if (incremental) rec.agySessionId = entry.agySessionId;
              else {
                retryAttempt = ++operation.retryAttempt;
                emitAgyBudget(onBudget, { transport: 'acp', stage, outcome: 'retry', reasonCode: 'acp-reload-rejected',
                  limitBytes, incremental: true, retryAttempt, startedAt, requestCorrelation });
              }
            }
            if (!incremental) {
              if (map.delete(key)) await save();
              stage = 'session/new';
              rec.agySessionId = await client.newSession({model:options.model,signal:options.signal});
            }
          }
          clearTimeout(rec.timer);
          const projected = projectFastAcpDelta(options.messages ?? [], bridge,
            incremental ? entry.syncedCount + 1 : 0, incremental ? rec.readReceipt : undefined);
          const { messages, fastSavedBytes, receipt } = projected;
          rec.readReceipt = undefined;
          const request = incremental ? { messages } : { ...options, messages };
          stage = 'context-delivery';
          // The archive pointer must name a reader this process allows: the DSH
          // read tool on a bridged route, the CLI's read_file only when native
          // tools are not denied. Cancellation stops before any archive write.
          const payload = await deliverAcpContext(request,{contextDir:rec.contextDir,incremental,fastSavedBytes,onWarn:warn,bridge,nativeRead:rec.denyNativeTools!==true,signal:options.signal,limitBytes,onBudget,retryAttempt,requestCorrelation});
          assertCurrent();
          // Clear the durable checkpoint before the RPC: an interrupted provider
          // turn may have mutated upstream even if it never produced its answer.
          if (map.delete(key)) await save();
          assertCurrent();
          const text = [];
          let calls = '';
          const callNames = [];
          // Public text emitted after the last observed tool call in this
          // step. Reset on every call so a mixed step backs up only its
          // post-call segment, never pre-call interim/echo text.
          let textAfterLastCall = [];
          let acpTurnsSent = 0;
          let lastRawAnswer = '';
          const promptAcp = (promptText) => {
            assertCurrent();
            const budget = measureAgyText(promptText, 'acp', limitBytes);
            if (!budget.fits) {
              try {
                emitAgyBudget(onBudget, { transport: 'acp', stage: 'session/prompt', outcome: 'rejected', reasonCode: 'budget-over-limit',
                  limitBytes, fullTextBytes: budget.textBytes, deliveredTextBytes: 0, retryAttempt, startedAt, requestCorrelation });
              } catch {}
              throw new AgyCliError(`Antigravity ACP prompt is ${budget.textBytes} UTF-8 bytes (limit ${budget.limitBytes}); nothing was sent.`, 'INVALID_REQUEST', { ...budget, reason: 'budget' });
            }
            acpTurnsSent += 1;
            lastRawAnswer = '';
            const started = performance.now();
            const raw = rec.client.prompt({sessionId:rec.agySessionId,text:promptText,signal:options.signal});
            return (async function* () {
              let usage, finished = false;
              for await (const chunk of raw) {
                if (chunk.type === 'usage') usage = chunk.usage;
                if (chunk.type === 'finish' && !finished) {
                  finished = true;
                  if (!['error','aborted'].includes(chunk.reason?.kind)) {
                    recordAgyPrompt(onMetrics, 'acp', options, bridge, budget.textBytes, started, usage, acpTurnsSent === 1 ? projected : undefined);
                  }
                }
                if (chunk.type === 'text-delta' && typeof chunk.text === 'string') lastRawAnswer += chunk.text;
                yield chunk;
              }
            })();
          };
          stage = 'session/prompt';
          const source = promptAcp(payload.text);
          const onCorrection = () => {
            retryAttempt = ++operation.retryAttempt;
            emitAgyBudget(onBudget, { transport: 'acp', stage, outcome: 'retry', reasonCode: 'bridge-correction',
              limitBytes, retryAttempt, startedAt, requestCorrelation });
          };
          for await (const chunk of bridge === undefined ? source : bridged(source, bridge, promptAcp, limitBytes, { onBudget, requestCorrelation, retryAttempt, startedAt, limitBytes, onCorrection })) {
            if (chunk.type === 'text-delta') {
              text.push(chunk.text);
              if (callNames.length > 0) textAfterLastCall.push(chunk.text);
            }
            if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') {
              calls += canonicalAnswer([chunk.block]);
              if (typeof chunk.block.name === 'string') callNames.push(chunk.block.name);
              textAfterLastCall = [];
            }
            if (chunk.type === 'finish' && chunk.reason.kind !== 'error' && chunk.reason.kind !== 'aborted' && text.join('') !== ACP_DENIED_ANSWER) {
              if (generation === epoch && !stopped) {
                const priorTurns = incremental && Number.isInteger(entry?.committedTurns) ? entry.committedTurns : 0;
                map.set(key, {agySessionId:rec.agySessionId,model:options.model,workspaceDir,effort:options.reasoningEffort ?? null,bridgeKey,bridgeTag:bridge?.tag ?? null,
                  syncedCount:(options.messages ?? []).length,lastFingerprint:fingerprint(options.messages ?? [],options.system),answerFingerprint:digest(text.join('') + calls),
                  committedTurns: priorTurns + acpTurnsSent, lastReplayAnswerDigest: createHash('sha256').update(lastRawAnswer.trim()).digest('hex')});
                await save();
                committed = true;
                if (receipt && acpTurnsSent === 1 && !payload.archivePath && callNames.length === 1 && callNames[0] === 'read'
                    && payload.text.includes(receipt.id)) rec.readReceipt = receipt;
                scheduleIdle(key,rec);
                // Public-answer backup: call-free text, or (for a mixed
                // step) only the segment emitted after the last observed
                // tool call. Best effort and silent on success (a notice
                // every backed-up turn would be log spam; the stable path
                // is the record): only a failure warns, and it must never
                // fail the turn. A completed-write claim with no observed
                // write/edit-like call in this step gets one discreet,
                // content-free warning — unverified, never "not written" —
                // and never blocks or alters the emitted chunks.
                const assessment = assessPublicAnswer({ text: text.join(''), callNames, textAfterLastCall: textAfterLastCall.join('') });
                try {
                  await savePublicAnswerIfNeeded({ dir: rec.contextDir, turnNo: priorTurns + acpTurnsSent, text: text.join(''), callNames, textAfterLastCall: textAfterLastCall.join('') });
                } catch {
                  warn('Antigravity public answer could not be saved to the session directory.');
                }
                if (assessment.unprovenWriteClaim) {
                  warn('Antigravity public text mentioned a completed file write, but this transport did not observe a matching write/edit-like tool call in this step; treat it as unverified (this does not establish whether any file exists).');
                }
              }
            }
            emitted = true;
            yield chunk;
          }
          if (!committed && !emitted) throw new AgyCliError('Antigravity ACP ended without output', 'ACP_TRANSPORT');
          break;
        } catch (error) {
          broken = error;
          if (options.signal?.aborted) throw new AgyCliError('Antigravity ACP request cancelled', 'ABORTED');
          if (emitted || !FALLBACK_CODES.has(error?.code)) throw error;
          await close(key);
          const promptBytes = measureCliPromptBytes(options);
          const detail = broken.acpDiagnostic ?? (broken.code === 'TIMEOUT' ? 'ACP request timed out' : 'no safe detail available');
          const reasonCode = broken.code === 'TIMEOUT' ? 'acp-timeout' : 'acp-transport';
          const decision = { transport: 'stream-json', stage, limitBytes: MAX_AGY_PROMPT_BYTES, fullTextBytes: promptBytes,
            incremental, retryAttempt, startedAt, requestCorrelation };
          if (promptBytes === undefined) {
            emitAgyBudget(onBudget, { ...decision, outcome: 'rejected', reasonCode: 'fallback-unmeasurable', deliveredTextBytes: 0 });
            const message = `Antigravity ACP unavailable (${broken.code}, stage=${stage}, ${detail}, operation=${requestCorrelation}); skipped stream-json fallback because its prompt could not be measured.`;
            warn(message);
            throw new AgyCliError(message, broken.code, { acpDiagnostic: detail, stage });
          }
          if (promptBytes > MAX_AGY_PROMPT_BYTES) {
            if (attempt === 0 && SESSION_RETRY_STAGES.has(stage) && !stopped && generation === epoch && modeOf() === 'acp') {
              warn(`Antigravity ACP failed on a long session (${broken.code}, stage=${stage}, ${detail}, operation=${requestCorrelation}); retrying ACP on a fresh session instead of falling back to stream-json compaction`);
              emitAgyBudget(onBudget, { transport: 'acp', stage, outcome: 'retry', reasonCode, limitBytes,
                incremental, retryAttempt: ++operation.retryAttempt, startedAt, requestCorrelation });
              continue;
            }
            const message = `Antigravity ACP unavailable (${broken.code}, stage=${stage}, ${detail}, operation=${requestCorrelation}); skipped stream-json fallback because full history (${promptBytes} bytes) exceeds the ${MAX_AGY_PROMPT_BYTES}-byte CLI ceiling and would force compaction.`;
            warn(message);
            emitAgyBudget(onBudget, { ...decision, outcome: 'rejected', reasonCode: 'fallback-over-limit', deliveredTextBytes: 0 });
            throw new AgyCliError(message, broken.code, { acpDiagnostic: detail, stage, promptBytes });
          }
          fallbackDecision = { ...decision, outcome: 'fallback', reasonCode };
          break;
        }
      }
    } finally {
      if (!committed) await close(key);
      active.delete(key);
    }
    if (fallbackDecision) {
      // Never log raw provider errors: stderr/RPC messages may contain prompt data.
      const detail = broken.acpDiagnostic ?? (broken.code === 'TIMEOUT' ? 'ACP request timed out' : 'no safe detail available');
      warn(`Antigravity ACP unavailable before streaming (${broken.code}, stage=${stage}, ${detail}, operation=${requestCorrelation}); using stream-json for this turn`);
      emitAgyBudget(onBudget, fallbackDecision);
      yield* streamFallback(options,key);
    }
  }
  return {stream,disposeAll,closeLive};
}
