import assert from 'node:assert/strict';
import test from 'node:test';
import { Context } from '@deepseek-ai/cordis';

import { createDecisionRunner, createSystemOneTool } from '../components/subscriptions/lib/tools/systemone.js';
import { createDecisionService, DECISION_SERVICE } from '../components/subscriptions/lib/decision-service.js';

const PNG = 'data:image/png;base64,iVBORw0KGgo=';
const HOSTS = { 'api.typesafe.ai': 'typesafe', 'generativelanguage.googleapis.com': 'aistudio', 'api.liquid.ai': 'liquid' };
const ask = { state: 's', questions: { ok: { type: 'noul', instructions: '?' } } };
const good = { answers: { ok: { type: 'noul', noul: 0.9 } }, usage: { input_tokens: 5, output_tokens: 0 } };
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** Every provider configured; `answer(provider, body, signal)` replaces the network. */
function lab(answer = () => json(good), options = {}) {
  const sent = [];
  const account = (id) => ({ list: async () => [{ key: id }], session: async () => ({ accessToken: `${id}_12345678` }) });
  const runner = createDecisionRunner({
    typesafeTokens: account('typesafe'), aistudioTokens: account('aistudio'), liquidTokens: account('liquid'),
    fetchFn: async (url, init) => {
      const provider = HOSTS[new URL(url).host];
      const body = JSON.parse(init.body);
      sent.push({ provider, body });
      return answer(provider, body, init.signal);
    },
    ...options,
  });
  return { runner, sent, tried: () => sent.map((s) => s.provider) };
}

test('content a provider cannot read is never dropped: it goes to one that can, or nowhere', async () => {
  const image = { ...ask, images: [PNG] };
  const auto = lab();
  assert.equal((await auto.runner.decide(image)).provider, 'aistudio', 'TypeSafe comes first but does not read images');
  assert.equal(auto.sent[0].body.input.at(-1).type, 'image');

  const box = { state: 's', questions: { where: { type: 'box', instructions: '?' } } };
  for (const [request, message] of [
    [{ ...image, provider: 'typesafe' }, /TypeSafe Jev does not support images; nothing was sent/],
    [{ ...ask, assets: { a: PNG }, model: 'd1' }, /Liquid AI does not support assets/],
    [{ ...box, provider: 'aistudio' }, /Google AI Studio does not support box/],
    [{ ...image, assets: { a: PNG } }, /no configured decision provider supports images with assets/],
    [{ ...ask, images: ['C:/shot.png'] }, /images\[0\] must be a base64 image data URL/],
    [{ ...ask, images: [PNG, 7] }, /images\[1\]/],
  ]) {
    const { runner, sent } = lab();
    await assert.rejects(runner.decide(request), message);
    assert.equal(sent.length, 0);
  }
});

test('refused content stops the chain; a provider failure moves on, but only without an explicit choice', async () => {
  for (const status of [400, 413, 422]) {
    const { runner, tried } = lab(() => json({ error: 'bad request' }, status));
    await assert.rejects(runner.decide(ask), new RegExp(`HTTP ${status}`));
    assert.deepEqual(tried(), ['typesafe']);
  }
  const failures = [() => json({ error: 'x' }, 401), () => json({ error: 'x' }, 429), () => json({ error: 'x' }, 503),
    () => json({ error: { message: 'API key not valid. Please pass a valid API key.' } }, 400),
    () => { throw new TypeError('fetch failed'); }, () => new Response('<html>', { status: 200 })];
  for (const failure of failures) {
    const auto = lab((provider) => (provider === 'typesafe' ? failure() : json(good)));
    assert.equal((await auto.runner.decide(ask)).provider, 'aistudio');
    const fixed = lab(failure);
    await assert.rejects(fixed.runner.decide({ ...ask, provider: 'typesafe' }));
    assert.deepEqual(fixed.tried(), ['typesafe']);
  }
  const all = lab(() => json({ error: 'x' }, 503));
  await assert.rejects(all.runner.decide(ask), /all attempted decision providers failed — typesafe .*; aistudio .*; liquid /);
});

test('a 200 without a usable answer is a failure, not a negative answer', async () => {
  const questions = {
    n: { type: 'noul', instructions: '?' }, c: { type: 'choice', instructions: '?', criteria: { yes: 'y', no: 'n' } },
    s: { type: 'score', instructions: '?', criteria: ['low', 'mid', 'high'] },
  };
  const answers = { n: { type: 'noul', noul: 0 }, c: { type: 'choice', choice: 'no' }, s: { type: 'score', score: 1.9 } };
  const decide = (reply) => lab(() => json(reply)).runner.decide({ state: 's', questions, provider: 'liquid' });
  assert.deepEqual((await decide({ answers })).answers, answers);
  for (const [bad, message] of [
    [{}, /"n" missing, "c" missing, "s" missing/],
    [{ ...answers, n: { type: 'noul', noul: 1.2 } }, /"n" without a probability/],
    [{ ...answers, c: { type: 'choice', choice: 'maybe' } }, /"c" outside the given options/],
    [{ ...answers, c: { type: 'choice', choice: 'toString' } }, /"c" outside the given options/],
    [{ ...answers, s: { type: 'score', score: 9 } }, /"s" outside the scale/],
    [{ ...answers, s: { type: 'noul', noul: 1 } }, /"s" answered as "noul"/],
  ]) await assert.rejects(decide({ answers: bad }), message);
  assert.deepEqual((await decide({ answers })).usage, { reported: false }, 'unknown usage is not zero');
  const box = (answer) => lab(() => json({ answers: { b: answer } })).runner.decide({ state: 's', questions: { b: { type: 'box', instructions: '?' } } });
  await assert.rejects(box({ type: 'box', confidence: 0.9 }), /"b" without a box/);
  assert.ok((await box({ type: 'box', box: [0, 0, 1, 1] })).answers.b);
});

test('a silent provider gives way to the next, and the whole chain has a deadline', async () => {
  // The interval stands for the open socket: a timeout alone does not keep Node running.
  const hang = (signal) => new Promise((_, reject) => {
    const socket = setInterval(() => {
      if (signal.aborted) { clearInterval(socket); reject(signal.reason); }
    }, 5);
  });
  const slow = lab((provider, _, signal) => (provider === 'typesafe' ? hang(signal) : json(good)), { attemptTimeoutMs: 30 });
  assert.equal((await slow.runner.decide(ask)).provider, 'aistudio');
  const dead = lab((_, __, signal) => hang(signal));
  await assert.rejects(dead.runner.decide(ask, { timeoutMs: 30 }));
  assert.deepEqual(dead.tried(), ['typesafe'], 'no provider is tried after the deadline');
  const cancel = new AbortController();
  const cancelled = lab((_, __, signal) => { cancel.abort(new Error('user stopped')); return hang(signal); });
  await assert.rejects(cancelled.runner.decide(ask, { signal: cancel.signal }), /user stopped/);
  assert.equal(cancelled.sent.length, 1);

  const deaf = new AbortController();
  const ignores = lab(async () => { deaf.abort(new Error('user stopped')); return json(good); });
  await assert.rejects(ignores.runner.decide(ask, { signal: deaf.signal }), /user stopped/, 'an answer after the cancellation is not used');
  const never = { list: () => new Promise(() => {}), session: () => new Promise(() => {}) };
  const alive = setInterval(() => {}, 5);
  await assert.rejects(createDecisionRunner({ liquidTokens: never }).decide(ask, { timeoutMs: 30 }), { name: 'TimeoutError' }, 'reading the accounts counts too');
  clearInterval(alive);
});

test('a provider answers only if allowed when the session started and still allowed now', async () => {
  const START = 100;
  const run = async (rule) => {
    const { runner, tried } = lab(undefined, { providerEnabled: rule });
    const tool = createSystemOneTool({ runner });
    await tool.execute(ask, { agent: { session: { header: { createdAt: START } } } });
    return tried()[0];
  };
  assert.equal(await run((id, at) => !(id === 'typesafe' && at === undefined)), 'aistudio', 'revoked since');
  assert.equal(await run((id, at) => !(id === 'typesafe' && at === START)), 'aistudio', 'not allowed at the start');
  assert.equal(await run(() => true), 'typesafe');

  let allowed = true;
  const revoked = lab(() => { allowed = false; return json({ error: 'x' }, 503); }, { providerEnabled: () => allowed });
  await assert.rejects(revoked.runner.decide(ask), /aistudio .*turned off meanwhile/);
  assert.deepEqual(revoked.tried(), ['typesafe'], 'a revocation during the chain stops the next provider');
});

test('the service follows its owner and says who would answer', async () => {
  const host = new Context();
  assert.equal(host.get(DECISION_SERVICE), undefined);
  const { runner, sent } = lab(undefined, { decisionPriority: () => [{ provider: 'liquid', model: 'd1.3-ultra' }] });
  const owner = host.plugin({ name: 'owner', inject: [], apply(ctx) {
    const { service, close } = createDecisionService(runner);
    ctx.reflect.provide(DECISION_SERVICE, service);
    ctx.effect(() => close);
  } });
  await owner.await();
  const held = host.get(DECISION_SERVICE);
  assert.deepEqual([held.version, held.live, await held.first()], [1, true, { provider: 'liquid', model: 'd1.3-ultra' }]);
  assert.equal((await held.decide(ask)).model, 'd1.3-ultra');
  await owner.dispose();
  assert.equal(host.get(DECISION_SERVICE), undefined);
  assert.deepEqual([held.live, await held.first()], [false, undefined]);
  await assert.rejects(held.decide(ask), /turned off/);
  assert.equal(sent.length, 1);
  const none = createDecisionService(createDecisionRunner({})).service;
  assert.equal(await none.first(), undefined, 'no key configured');
});
