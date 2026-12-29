import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile, realpath, lstat } from 'node:fs/promises';
import path from 'node:path';
import { ACP_DENIED_ANSWER, createAcpClient } from './antigravity-acp-client.js';
import { deliverAcpContext } from './antigravity-context-delivery.js';
import { projectFastAcpDelta, projectFastResults, receiptDelivered } from './antigravity-fast-mode.js';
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
// Match agy CLI's multimodal per-image cap (2000px per side, 3.75 MiB raw) and
// bound total inline base64 bytes per ACP request so multi-image histories trigger
// DSH image offload before overflowing memory or JSON-RPC stdin framing.
const ACP_IMAGE_LIMIT = { maxEdge: 2_000, maxBytes: 3_750_000, softBytes: 1_000_000 };
const ACP_REQUEST_IMAGE_BUDGET = 20 * 1024 * 1024;
const IMAGE_OFFLOAD_REQUIRED = 'IMAGE_OFFLOAD_REQUIRED';

const blockHasImage = (block) => block?.type === 'image'
  || (block?.type === 'tool-result' && Array.isArray(block.content) && block.content.some(blockHasImage));
const blockHasRetainedImage = (block) => block?.type === 'image'
  ? block.offloaded !== true
  : block?.type === 'tool-result' && Array.isArray(block.content) && block.content.some(blockHasRetainedImage);
const messagesHaveImage = (messages) => Array.isArray(messages) && messages.some((m) => Array.isArray(m?.content) && m.content.some(blockHasImage));
const messagesHaveRetainedImage = (messages) => Array.isArray(messages) && messages.some((m) => Array.isArray(m?.content) && m.content.some(blockHasRetainedImage));

function auxiliaryImagePlaceholder(block) {
  const ref = block?.attachment;
  const name = typeof ref?.name === 'string' && ref.name.length > 0 ? JSON.stringify(ref.name) : undefined;
  const id = typeof ref?.attachmentId === 'string' && ref.attachmentId.length > 0 ? ref.attachmentId.slice(0, 15) : undefined;
  const label = name && id ? `${name} (${id})` : name ?? id ?? 'attached image';
  return { type: 'text', text: `[image omitted on text-only Antigravity auxiliary route: ${label}]` };
}

function projectAuxiliaryImages(messages) {
  if (!messagesHaveImage(messages)) return messages;
  const replaceBlocks = (blocks) => blocks.map((block) => {
    if (block?.type === 'image') return auxiliaryImagePlaceholder(block);
    if (block?.type === 'tool-result' && Array.isArray(block.content)) {
      return { ...block, content: replaceBlocks(block.content) };
    }
    return block;
  });
  return messages.map((message) => (Array.isArray(message?.content) && message.content.some(blockHasImage)
    ? { ...message, content: replaceBlocks(message.content) }
    : message));
}

function defaultImageTarget(ref, limit) {
  if (!ref || !Number.isFinite(ref.width) || !Number.isFinite(ref.height) || ref.width <= 0 || ref.height <= 0) return undefined;
  const maxBytes = limit.softBytes === undefined ? limit.maxBytes : Math.min(limit.maxBytes, limit.softBytes);
  const longEdge = Math.max(ref.width, ref.height);
  if (!(longEdge > limit.maxEdge)) {
    if (limit.softBytes === undefined || !(ref.bytes !== undefined && ref.bytes > maxBytes)) return undefined;
    return { width: ref.width, height: ref.height, maxPixels: ref.width * ref.height, maxBytes };
  }
  const short = (edge) => Math.max(1, Math.floor(edge * limit.maxEdge / longEdge));
  const width = ref.width >= ref.height ? limit.maxEdge : short(ref.width);
  const height = ref.width >= ref.height ? short(ref.height) : limit.maxEdge;
  return { width, height, maxPixels: width * height, maxBytes };
}

async function fallbackResolveImages(messages, attachments, signal, limit) {
  const readForRequest = async (ref) => {
    if (attachments === undefined) {
      throw new AgyCliError('Antigravity ACP image input requires the harness attachment store', 'UNSUPPORTED');
    }
    const target = limit === undefined ? undefined : defaultImageTarget(ref, limit);
    if (target !== undefined && typeof attachments.readImageRequest === 'function') {
      try {
        const version = await attachments.readImageRequest(ref, target, signal);
        return { data: version.data, mediaType: version.mediaType };
      } catch (error) {
        if (signal?.aborted) throw error;
      }
    }
    const stored = await attachments.readImage(ref, signal);
    return { data: stored.data, mediaType: stored.ref?.mediaType ?? ref?.mediaType };
  };
  const resolveBlock = async (block) => {
    if (block?.type === 'tool-result' && Array.isArray(block.content)) {
      return [{ ...block, content: (await Promise.all(block.content.map(resolveBlock))).flat() }];
    }
    if (block?.type !== 'image') return [block];
    if (block.offloaded === true) {
      const id = block.attachment?.attachmentId ?? 'unknown';
      return [{ type: 'text', text: `[image omitted to fit request image limits; ${id}]` }];
    }
    if (typeof block.dataBase64 === 'string' && block.dataBase64.length > 0 && typeof block.mediaType === 'string' && block.mediaType.length > 0) {
      return [block];
    }
    if (block.attachment === undefined) return [block];
    const { data, mediaType } = await readForRequest(block.attachment);
    return [{ type: 'image', mediaType, dataBase64: Buffer.from(data).toString('base64') }];
  };
  return Promise.all(messages.map(async (message) => (Array.isArray(message?.content) && message.content.some(blockHasImage)
    ? { ...message, content: (await Promise.all(message.content.map(resolveBlock))).flat() }
    : message)));
}

function countImageOffload(messages, maxBase64Bytes) {
  const lengths = [];
  const visit = (blocks) => {
    for (const block of blocks) {
      if (block?.type === 'image' && typeof block.dataBase64 === 'string') lengths.push(block.dataBase64.length);
      else if (block?.type === 'tool-result' && Array.isArray(block.content)) visit(block.content);
    }
  };
  for (const message of messages) {
    if (message?.role !== 'assistant' && Array.isArray(message?.content)) visit(message.content);
  }
  let excess = lengths.reduce((sum, bytes) => sum + bytes, 0) - maxBase64Bytes;
  let count = 0;
  while (excess > 0 && count < lengths.length) {
    excess -= lengths[count];
    count += 1;
  }
  return count;
}

function blockNeedsAttachmentResolve(block) {
  if (block?.type === 'image') {
    return block.offloaded === true || (block.attachment !== undefined && !(typeof block.dataBase64 === 'string' && block.dataBase64.length > 0));
  }
  return block?.type === 'tool-result' && Array.isArray(block.content) && block.content.some(blockNeedsAttachmentResolve);
}

async function prepareAcpImages(messages, {
  attachments, mapHostPath, resolveImages, hostSupportsImageOffload, requiredImageOffloadCount, signal,
  imageLimit = ACP_IMAGE_LIMIT, imageBudgetBytes = ACP_REQUEST_IMAGE_BUDGET,
}) {
  if (!messagesHaveImage(messages)) return { messages, images: [] };
  let resolved = messages;
  const indexed = [];
  for (let i = 0; i < messages.length; i += 1) {
    if (Array.isArray(messages[i]?.content) && messages[i].content.some(blockNeedsAttachmentResolve)) indexed.push(i);
  }
  if (indexed.length > 0) {
    const resolver = typeof resolveImages === 'function'
      ? (subset) => resolveImages(subset, attachments, signal, imageLimit, mapHostPath)
      : (subset) => fallbackResolveImages(subset, attachments, signal, imageLimit);
    const resolvedSubset = await resolver(indexed.map((i) => messages[i]));
    resolved = messages.slice();
    indexed.forEach((msgIndex, pos) => { resolved[msgIndex] = resolvedSubset[pos]; });
  }
  if (hostSupportsImageOffload?.()) {
    const counter = typeof requiredImageOffloadCount === 'function' ? requiredImageOffloadCount : countImageOffload;
    const arrayMessages = resolved.filter((m) => Array.isArray(m?.content));
    const offloadImages = counter(arrayMessages, imageBudgetBytes);
    if (offloadImages > 0) {
      throw new AgyCliError(
        `Antigravity ACP request images exceed the ${imageBudgetBytes}-byte base64 budget; ${offloadImages} more oldest image(s) must be offloaded`,
        IMAGE_OFFLOAD_REQUIRED,
        { offloadImages },
      );
    }
  }
  const images = [];
  const extractBlocks = (blocks) => blocks.map((block) => {
    if (block?.type === 'tool-result' && Array.isArray(block.content)) {
      return { ...block, content: extractBlocks(block.content) };
    }
    if (block?.type !== 'image') return block;
    if (typeof block.dataBase64 === 'string' && block.dataBase64.length > 0 && typeof block.mediaType === 'string' && block.mediaType.length > 0) {
      images.push({ data: block.dataBase64, mimeType: block.mediaType });
      return { type: 'text', text: `[Attached image #${images.length} (${block.mediaType})]` };
    }
    throw new AgyCliError('Antigravity ACP image block could not be resolved to inline base64 data', 'UNSUPPORTED_CONTENT');
  });
  const textMessages = resolved.map((message) => (Array.isArray(message?.content) && message.content.some(blockHasImage)
    ? { ...message, content: extractBlocks(message.content) }
    : message));
  return { messages: textMessages, images };
}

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

// Google can refuse a whole conversation because of some text in it, with a 429
// that looks like exhausted quota. That text usually arrived in a tool output,
// and DSH history keeps it, so every rebuild would be refused again.
const WITHHELD_OUTPUT = '[Output withheld: Google refused a request that contained it. Run the tool again only if you still need it, with a narrower target.]';
const WITHHELD_LIMIT = 256;
// A refusal normally resumes within the same answer. The model can fetch the
// refused text again and each round takes minutes, so a loop has to end.
const AUTO_RESUME_LIMIT = 3;
const AUTO_RESUME_WINDOW_MS = 30 * 60_000;
const RESUMED_NOTICE = '[Antigravity: Google refused this request, so earlier tool outputs were left out and it was sent again.]\n\n';
function lastResultId(message) {
  if (message?.role === 'tool') return message.toolCallId ?? message.source?.callId;
  return Array.isArray(message?.content) ? message.content.findLast(b => b?.type === 'tool-result')?.toolCallId : undefined;
}
/** Messages with every tool output up to `throughId` replaced; undefined when that result is gone (compacted). */
function withholdToolOutputs(messages, throughId) {
  const end = messages.findLastIndex(m => lastResultId(m) === throughId);
  if (end < 0) return undefined;
  const content = [{ type: 'text', text: WITHHELD_OUTPUT }];
  return messages.map((m, i) => {
    if (i > end || lastResultId(m) === undefined) return m;
    return { ...m, content: m.role === 'tool' ? content : m.content.map(b => b?.type === 'tool-result' ? { ...b, content } : b) };
  });
}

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
  if (parsed.hallucinatedTurn === true) budget?.onHallucinatedTurn?.();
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
      if (parsed.hallucinatedTurn === true) budget?.onHallucinatedTurn?.();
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
  startupTimeoutMs, turnTimeoutMs, maxProcesses = 8, limitBytes = AGY_TEXT_LIMITS.acp,
  resolveAttachments, resolveHostPathMapper, resolveImages, hostSupportsImageOffload, requiredImageOffloadCount,
  imageLimit = ACP_IMAGE_LIMIT, imageBudgetBytes = ACP_REQUEST_IMAGE_BUDGET, quotaExhausted, now = Date.now,
}) {
  measureAgyText('', 'acp', limitBytes);
  if (!path.isAbsolute(root)) throw new TypeError('ACP storage path must be absolute');
  const bindingsFile = path.join(root, 'agy-acp-sessions.json');
  const live = new Map(), active = new Set(), cliRetries = new Map();
  // Session key -> id of the last tool result kept out after a content refusal.
  const withheld = new Map();
  const autoResumes = new Map(); // Session key -> times of its recent automatic resumes.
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
          for (const [key, id] of Object.entries(data.withheld ?? {})) {
            if (/^[a-f\d]{64}$/u.test(key) && typeof id === 'string') withheld.set(key, id);
          }
        }
      } catch (err) { if (err.code !== 'ENOENT') warn('Antigravity ACP binding could not be read; rebuilding from DSH history'); }
    })();
    await loading;
    return bindings;
  }
  async function save() {
    writes = writes.then(async () => {
      try { await atomicWrite(bindingsFile, {version:STATE_VERSION,entries:Object.fromEntries(bindings),withheld:Object.fromEntries(withheld)}); }
      catch { warn('Antigravity ACP binding could not be saved'); }
    });
    await writes;
  }
  /**
   * After a content refusal, leave this session's tool outputs out from now on.
   * @returns `resume: true` to send the request again now, or the error to
   * surface, saying what the next message will do.
   */
  async function handleRefusal(error, key, options, canResume) {
    const fail = advice => ({ resume: false, error: new AgyCliError(`Antigravity refused this request after its own retries: ${error.refused} ${advice}`, error.code, { status: error.status }) });
    let exhausted;
    try { exhausted = await quotaExhausted?.(options.model); } catch { /* Unknown: recovery is still worth trying. */ }
    if (exhausted === true) return fail('Your Antigravity quota is used up. Wait for it to reset or use another model.');
    const reason = exhausted === false ? 'Your quota is not used up, so text in this conversation probably caused the refusal.' : 'If /usage still shows quota, text in this conversation probably caused the refusal.';
    const id = (options.messages ?? []).map(lastResultId).findLast(value => typeof value === 'string');
    if (id === undefined) return fail(`${reason} Start a new session or use another model.`);
    if (withheld.get(key) === id) return fail(`${reason} Earlier tool outputs were already left out. Start a new session or use another model.`);
    withheld.delete(key);
    withheld.set(key, id);
    if (withheld.size > WITHHELD_LIMIT) withheld.delete(withheld.keys().next().value);
    await save();
    warn('Antigravity refused the conversation content; earlier tool outputs of this session are left out from now on.');
    const recent = (autoResumes.get(key) ?? []).filter(at => now() - at < AUTO_RESUME_WINDOW_MS);
    const looping = recent.length >= AUTO_RESUME_LIMIT;
    if (canResume && !looping) {
      autoResumes.delete(key);
      autoResumes.set(key, [...recent, now()]);
      if (autoResumes.size > WITHHELD_LIMIT) autoResumes.delete(autoResumes.keys().next().value);
      return { resume: true };
    }
    const loop = looping ? ` This session already resumed by itself ${recent.length} times in the last 30 minutes, so it stopped.` : '';
    return fail(`${reason}${loop} Send another message to continue here: this session's earlier tool outputs will be left out, and the model can run tools again.`);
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
  // Stopped is final: falling back would start a CLI process, and resend the
  // request, after the component is gone.
  function assertRunning() {
    if (stopped) throw new AgyCliError('Antigravity is shutting down; the request was not sent again.', 'ACP_TRANSPORT');
  }
  async function* stream(options) {
    assertRunning();
    const startedAt = Date.now();
    const operation = beginBudgetOperation(options);
    options = { ...options, budgetOperation: operation, fastMode: fastModeForRequest(options) };
    const { requestCorrelation } = operation;
    const routeBudget = (outcome, reasonCode, retryAttempt = operation.retryAttempt) => emitAgyBudget(onBudget, { transport: 'stream-json',
      stage: 'routing', outcome, reasonCode, limitBytes: MAX_AGY_PROMPT_BYTES, startedAt, retryAttempt, requestCorrelation });
    // DSH conversation turns have no purpose tag. Auxiliary calls (including
    // explicit/native compaction) must never enter a user's ACP trajectory.
    if (options.purpose !== undefined) {
      routeBudget('bypass', 'auxiliary');
      const messages = projectAuxiliaryImages(options.messages);
      yield* streamCli(messages === options.messages ? options : { ...options, messages });
      return;
    }
    if (!options.sessionId) {
      if (messagesHaveRetainedImage(options.messages)) {
        throw new AgyCliError('Antigravity image input requires an ACP session', 'UNSUPPORTED_CONTENT');
      }
      routeBudget('bypass', 'auxiliary');
      const messages = projectAuxiliaryImages(options.messages);
      yield* streamCli(messages === options.messages ? options : { ...options, messages });
      return;
    }
    const key = digest(String(options.sessionId));
    if (modeOf() !== 'acp') {
      routeBudget('bypass', 'route-disabled');
      yield* streamFallback(options,key);
      return;
    }
    if (options.signal?.aborted) throw new AgyCliError('Antigravity ACP request cancelled', 'ABORTED');
    if (active.has(key)) throw new AgyCliError('Antigravity ACP already has an active turn for this session', 'INVALID_REQUEST');
    const retry = cliRetries.get(key);
    if (retry) {
      cliRetries.delete(key);
      if (retry.expires >= Date.now() && retry.request === requestKey(options)) {
        // The legacy route hint is not proof of a DSH recovery handoff.
        routeBudget('retry', 'fallback-retry');
        active.add(key);
        try { yield* streamFallback(options,key); }
        finally { active.delete(key); }
        return;
      }
    }
    active.add(key);
    const epoch = generation;
    let emitted = false, committed = false, fallbackDecision, rec, broken, entry;
    let stage = 'binding-store';
    let visible = options.messages ?? [];
    let attempts = 2, notice = '';
    let reused = false, quotaResent = false;
    try {
      for (let attempt = 0; attempt < attempts; attempt += 1) {
        const forceRebuild = attempt > 0;
        const startedAt = Date.now();
        let retryAttempt = operation.retryAttempt;
        let incremental = false;
        rec = undefined;
        broken = undefined;
        stage = 'binding-store';
        try {
          const map = await store();
          if (withheld.has(key)) {
            const cut = withholdToolOutputs(options.messages ?? [], withheld.get(key));
            if (cut) visible = cut;
            else { withheld.delete(key); await save(); }
          }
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
          reused = rec !== undefined;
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
          const projected = projectFastAcpDelta(visible, bridge,
            incremental ? entry.syncedCount + 1 : 0, incremental ? rec.readReceipt : undefined);
          const { messages: rawMessages, fastSavedBytes, receipt } = projected;
          rec.readReceipt = undefined;
          stage = 'context-delivery';
          const { messages, images: promptImages } = await prepareAcpImages(rawMessages, {
            attachments: resolveAttachments?.(),
            mapHostPath: resolveHostPathMapper?.(),
            resolveImages,
            hostSupportsImageOffload,
            requiredImageOffloadCount,
            signal: options.signal,
            imageLimit,
            imageBudgetBytes,
          });
          assertCurrent();
          const request = incremental ? { messages } : { ...options, messages };
          // The archive pointer must name a reader this process allows: DSH
          // read or its OPS replacement on a bridged route, read_file only when native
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
          let hallucinatedTurn = false;
          const promptAcp = (promptText, images) => {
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
            const raw = rec.client.prompt({sessionId:rec.agySessionId,text:promptText,...(images?.length?{images}:{}),signal:options.signal});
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
          const source = promptAcp(payload.text, promptImages);
          const onCorrection = () => {
            retryAttempt = ++operation.retryAttempt;
            emitAgyBudget(onBudget, { transport: 'acp', stage, outcome: 'retry', reasonCode: 'bridge-correction',
              limitBytes, retryAttempt, startedAt, requestCorrelation });
          };
          for await (const chunk of bridge === undefined ? source : bridged(source, bridge, promptAcp, limitBytes, { onBudget, requestCorrelation, retryAttempt, startedAt, limitBytes, onCorrection, onHallucinatedTurn: () => { hallucinatedTurn = true; } })) {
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
                if (hallucinatedTurn) {
                  // The raw agy history now holds a simulated turn; do not
                  // commit the binding. `committed` stays false so the
                  // finally closes this poisoned ACP process and the next
                  // step opens a clean session from DSH's clean history.
                  warn('Antigravity ACP reply contained a simulated follow-up turn after tool calls; discarded trailing turn and reset the ACP session for the next step.');
                } else {
                  map.set(key, {agySessionId:rec.agySessionId,model:options.model,workspaceDir,effort:options.reasoningEffort ?? null,bridgeKey,bridgeTag:bridge?.tag ?? null,
                    syncedCount:(options.messages ?? []).length,lastFingerprint:fingerprint(options.messages ?? [],options.system),answerFingerprint:digest(notice + text.join('') + calls),
                    committedTurns: priorTurns + acpTurnsSent, lastReplayAnswerDigest: createHash('sha256').update(lastRawAnswer.trim()).digest('hex')});
                  await save();
                  committed = true;
                  if (receipt && acpTurnsSent === 1 && !payload.archivePath
                      && receiptDelivered(payload.text, receipt, messages)) rec.readReceipt = receipt;
                  scheduleIdle(key,rec);
                }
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
            if (notice && !emitted) {
              yield { type: 'block-start', index: 0, blockType: 'text' };
              yield { type: 'text-delta', index: 0, text: notice };
              yield { type: 'block-end', index: 0, block: { type: 'text', text: notice } };
            }
            emitted = true;
            yield notice && Number.isInteger(chunk.index) ? { ...chunk, index: chunk.index + 1 } : chunk;
          }
          if (!committed && !emitted) throw new AgyCliError('Antigravity ACP ended without output', 'ACP_TRANSPORT');
          break;
        } catch (error) {
          broken = error;
          if (options.signal?.aborted) throw new AgyCliError('Antigravity ACP request cancelled', 'ABORTED');
          if (typeof error?.quota === 'string') {
            // agy reads the login only when it starts, so a process kept from an
            // earlier turn can still use an account the person has switched from.
            if (emitted || !reused || quotaResent) throw error;
            let exhausted;
            try { exhausted = await quotaExhausted?.(options.model); } catch { /* Unknown: one new process settles it. */ }
            if (options.signal?.aborted) throw new AgyCliError('Antigravity ACP request cancelled', 'ABORTED');
            if (exhausted === true) throw error;
            await close(key);
            warn('Antigravity quota was used up for the account of a running process; sending the request again with the current login.');
            quotaResent = true;
            attempts += 1;
            continue;
          }
          if (typeof error?.refused === 'string') {
            const refusal = await handleRefusal(error, key, options, !emitted);
            if (options.signal?.aborted) throw new AgyCliError('Antigravity ACP request cancelled', 'ABORTED');
            if (!refusal.resume) throw refusal.error;
            await close(key);
            notice = RESUMED_NOTICE;
            attempts += 1; // An earlier transport retry must not use up this resend.
            continue;
          }
          if (emitted || !FALLBACK_CODES.has(error?.code)) throw error;
          await close(key);
          const hasImages = messagesHaveRetainedImage(visible);
          const promptBytes = hasImages ? undefined : measureCliPromptBytes({ ...options, messages: visible });
          const detail = broken.acpDiagnostic ?? (broken.code === 'TIMEOUT' ? 'ACP request timed out' : 'no safe detail available');
          const reasonCode = broken.code === 'TIMEOUT' ? 'acp-timeout' : 'acp-transport';
          const decision = { transport: 'stream-json', stage, limitBytes: MAX_AGY_PROMPT_BYTES, fullTextBytes: promptBytes,
            incremental, retryAttempt, startedAt, requestCorrelation };
          if (hasImages) {
            if (attempt === 0 && SESSION_RETRY_STAGES.has(stage) && !stopped && generation === epoch && modeOf() === 'acp') {
              warn(`Antigravity ACP failed on an image request (${broken.code}, stage=${stage}, ${detail}, operation=${requestCorrelation}); retrying ACP on a fresh session instead of falling back to text-only stream-json`);
              emitAgyBudget(onBudget, { transport: 'acp', stage, outcome: 'retry', reasonCode, limitBytes,
                incremental, retryAttempt: ++operation.retryAttempt, startedAt, requestCorrelation });
              continue;
            }
            emitAgyBudget(onBudget, { ...decision, outcome: 'rejected', reasonCode: 'fallback-unmeasurable', deliveredTextBytes: 0 });
            const message = `Antigravity ACP unavailable (${broken.code}, stage=${stage}, ${detail}, operation=${requestCorrelation}); skipped stream-json fallback because stream-json is text-only and cannot carry images.`;
            warn(message);
            throw new AgyCliError(message, broken.code, { acpDiagnostic: detail, stage });
          }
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
      // The CLI fallback is still this turn: the session stays busy until it ends.
      if (!fallbackDecision) active.delete(key);
    }
    if (!fallbackDecision) return;
    try {
      assertRunning();
      // Never log raw provider errors: stderr/RPC messages may contain prompt data.
      const detail = broken.acpDiagnostic ?? (broken.code === 'TIMEOUT' ? 'ACP request timed out' : 'no safe detail available');
      warn(`Antigravity ACP unavailable before streaming (${broken.code}, stage=${stage}, ${detail}, operation=${requestCorrelation}); using stream-json for this turn`);
      emitAgyBudget(onBudget, fallbackDecision);
      yield* streamFallback({ ...options, messages: visible },key);
    } finally {
      active.delete(key);
    }
  }
  return {stream,disposeAll,closeLive};
}
