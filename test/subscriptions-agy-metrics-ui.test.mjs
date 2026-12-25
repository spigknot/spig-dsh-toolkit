import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const client = readFileSync(new URL('../components/subscriptions/lib/client.js', import.meta.url), 'utf8');

function nodesOf(node) {
	if (Array.isArray(node)) return node.flatMap(nodesOf);
	if (!node || typeof node !== 'object' || !node.props) return [];
	return [node, ...nodesOf(node.props.children)];
}

function textOf(node) {
	if (typeof node === 'string' || typeof node === 'number') return String(node);
	if (Array.isArray(node)) return node.map(textOf).join('');
	if (!node || typeof node !== 'object' || !node.props) return '';
	return textOf(node.props.children);
}

function createReactMock(initialStates = []) {
	let idx = 0;
	const states = [...initialStates];
	const setters = [];
	return {
		states,
		setters,
		resetIndex() { idx = 0; },
		react: {
			useId: () => 'agy-metrics-panel',
			useState: (init) => {
				const i = idx++;
				if (!(i in states)) states[i] = typeof init === 'function' ? init() : init;
				const set = (next) => {
					states[i] = typeof next === 'function' ? next(states[i]) : next;
				};
				setters[i] = set;
				return [states[i], set];
			},
			useCallback: (fn) => fn,
			useRef: (v) => ({ current: v }),
			useEffect: () => {},
		},
	};
}

function loadMetricsComponent({ callSubscriptionsAuth, states = [] } = {}) {
	const start = client.indexOf('function AgyMetricsPanel(');
	const end = client.indexOf('function SubscriptionsSection(');
	assert.ok(start !== -1 && end > start, 'AgyMetricsPanel must exist before SubscriptionsSection');
	const source = client.slice(start, end);
	const jsx = (tag, jsxProps) => typeof tag === 'function' ? tag(jsxProps) : { tag, props: jsxProps };
	const mock = createReactMock(states);
	const Comp = new Function(
		'react_jsx_runtime',
		'styles$5',
		'react',
		'callSubscriptionsAuth',
		'messageOf',
		`${source}
return AgyMetricsPanel;`,
	)(
		{ jsx, jsxs: jsx },
		{},
		mock.react,
		callSubscriptionsAuth ?? (async () => ({ paused: false, storageError: false, days: [] })),
		(err) => err instanceof Error ? err.message : String(err),
	);
	return { Comp, mock };
}

test('AgyMetricsPanel is collapsed by default and loads on demand when expanded', async () => {
	const rpcCalls = [];
	const { Comp, mock } = loadMetricsComponent({
		callSubscriptionsAuth: async (_rpc, method, payload) => {
			rpcCalls.push([method, payload]);
			return { paused: false, storageError: false, days: [] };
		},
	});
	const tree = Comp({ rpc: {}, t: (k) => k });
	const toggle = nodesOf(tree).find((n) => n.tag === 'button' && n.props['aria-expanded'] !== undefined);
	assert.ok(toggle, 'toggle button with aria-expanded must exist');
	assert.equal(toggle.props['aria-expanded'], false, 'collapsed by default');
	assert.equal(rpcCalls.length, 0, 'does not fetch before expanding');

	await toggle.props.onClick();
	assert.deepEqual(rpcCalls, [['agyMetrics', {}]]);
	assert.equal(mock.states[0], true, 'expanded state becomes true');
});

test('AgyMetricsPanel aggregates OFF vs ON, respects measured tokens, period and transport filters', () => {
	const today = new Date().toISOString().slice(0, 10);
	const oldDate = new Date(Date.now() - 10 * 86400000).toISOString().slice(0, 10);
	const snapshot = {
		paused: false,
		storageError: false,
		days: [
			{
				date: today, fast: false, transport: 'acp',
				requests: 4, measured: 2, inputTokens: 1000, cacheReadTokens: 200, outputTokens: 300,
				promptBytes: 4000, savedBytes: 100, optimizations: 1, rereads: 0, durationMs: 2000, delegated: 1,
			},
			{
				date: today, fast: true, transport: 'acp',
				requests: 2, measured: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0,
				promptBytes: 1500, savedBytes: 800, optimizations: 3, rereads: 2, durationMs: 1000, delegated: 1,
			},
			{
				date: oldDate, fast: true, transport: 'cli',
				requests: 5, measured: 5, inputTokens: 500, cacheReadTokens: 100, outputTokens: 150,
				promptBytes: 2500, savedBytes: 400, optimizations: 2, rereads: 1, durationMs: 5000, delegated: 0,
			},
		],
	};
	// states: [expanded=true, snapshot, loading=false, busy=false, error='', period='today', transport='all', confirmClear=false]
	const { Comp } = loadMetricsComponent({
		states: [true, snapshot, false, false, '', 'today', 'all', false],
	});
	const tree = Comp({ rpc: {}, t: (k) => k });
	const fullText = textOf(tree);
	assert.ok(fullText.includes('agyMetricsDisclaimer'), 'must show descriptive/non-billing disclaimer');
	assert.ok(/1[.,]?000/.test(fullText), 'shows input tokens');
	assert.ok(fullText.includes('agyMetricsAvgInputTokens'), 'shows avg new tokens per prompt');
	assert.ok(fullText.includes('agyMetricsAvgPromptBytes'), 'shows avg bytes per prompt');
	assert.ok(fullText.includes('—'), 'shows dash for unmeasured token average when measured === 0');
});

test('AgyMetricsPanel pause/resume and clear with explicit confirmation', async () => {
	const rpcCalls = [];
	const snapshot = { paused: false, storageError: true, days: [] };
	const { Comp, mock } = loadMetricsComponent({
		states: [true, snapshot, false, false, '', '30d', 'all', false],
		callSubscriptionsAuth: async (_rpc, method, payload) => {
			rpcCalls.push([method, payload]);
			return { paused: payload?.action === 'pause', storageError: false, days: [] };
		},
	});
	const tree = Comp({ rpc: {}, t: (k) => k });
	const buttons = nodesOf(tree).filter((n) => n.tag === 'button');
	const pauseBtn = buttons.find((b) => textOf(b).includes('agyMetricsPause'));
	assert.ok(pauseBtn, 'pause button exists');
	await pauseBtn.props.onClick();
	assert.deepEqual(rpcCalls[0], ['setAgyMetrics', { action: 'pause' }]);

	const clearBtn = buttons.find((b) => textOf(b).includes('agyMetricsClear'));
	assert.ok(clearBtn, 'clear button exists');
	clearBtn.props.onClick();
	assert.equal(rpcCalls.length, 1, 'clear does not fire RPC without confirmation');
	assert.equal(mock.states[7], true, 'confirmClear becomes true');
});

test('filters visibly reflect selection; destructive confirmation resets on collapse and double taps cannot duplicate actions', async () => {
	const calls = [];
	const {Comp,mock} = loadMetricsComponent({ states:[true,{paused:true,days:[]},false,false,'','today','cli',true],
		callSubscriptionsAuth:async (_rpc,method,payload)=>{ calls.push(payload); return {paused:true,days:[]}; } });
	const buttons = nodesOf(Comp({rpc:{},t:k=>k})).filter(n=>n.tag==='button');
	const button = key=>buttons.find(b=>textOf(b)===key);
	const confirm = button('agyMetricsClearConfirm');
	await Promise.all([confirm.props.onClick(),confirm.props.onClick()]);
	assert.deepEqual(calls,[{action:'clear'}]);
	assert.notDeepEqual(button('agyMetricsPeriodToday').props.style,button('agyMetricsPeriod30d').props.style);
	mock.states[7]=true;
	buttons[0].props.onClick();
	assert.equal(mock.states[7],false);
});

test('metrics show an actionable error, labelled filters and paused status even when collapsed', () => {
	const render = states => loadMetricsComponent({states}).Comp({rpc:{},t:k=>k});
	const nodes = nodesOf(render([true,null,false,false,'error']));
	const button = key=>nodes.find(n=>n.tag==='button' && textOf(n)===key);
	assert.equal(button('agyMetricsPause').props.disabled,true);
	assert.equal(button('agyMetricsClear').props.disabled,true);
	assert.equal(button('agyMetricsRefresh').props.disabled,false);
	assert.equal(nodes.filter(n=>n.props.role==='group' && n.props['aria-label']).length,2);
	assert.ok(textOf(render([false,{paused:true,days:[]}])).includes('agyMetricsPausedBadge'));
});

test('every metrics card says that pause and clear reach all providers', () => {
	for (const key of ['agyMetricsDisclaimer', 'providerMetricsDisclaimer']) {
		const texts = [...client.matchAll(new RegExp(`${key}: "([^"]+)"`, 'gu'))].map((m) => m[1]);
		assert.equal(texts.length, 2);
		assert.match(texts[0], /Pause or clear applies to (?:every provider|all local metrics)/u);
		assert.match(texts[1], /暂停或清除适用于/u);
	}
	assert.match(client, /agyMetricsClearConfirm: "Clear all providers/u);
});

test('EN and ZH translations exist and do not claim guaranteed savings', () => {
	assert.match(client, /agyMetricsTitle:\s*"/);
	assert.match(client, /agyMetricsDisclaimer:\s*"/);
	assert.doesNotMatch(client, /agyMetrics[^\n]*guaranteed savings/i);
});

test('AgyMetricsPanel isolates Antigravity from Codex/Claude/Muse and renders cacheWriteTokens for Claude', () => {
	const today = new Date().toISOString().slice(0, 10);
	const snapshot = {
		paused: false,
		storageError: false,
		days: [
			{ date: today, provider: 'antigravity', fast: false, transport: 'acp', requests: 2, measured: 2, inputTokens: 100, cacheReadTokens: 50, cacheWriteTokens: 0, outputTokens: 20, promptBytes: 500, savedBytes: 0, optimizations: 0, rereads: 0, durationMs: 400, delegated: 0 },
			{ date: today, provider: 'claude', fast: false, transport: 'http', requests: 3, measured: 3, inputTokens: 250, cacheReadTokens: 4000, cacheWriteTokens: 1234, outputTokens: 180, promptBytes: 0, savedBytes: 0, optimizations: 0, rereads: 0, durationMs: 900, delegated: 1 },
			{ date: today, provider: 'codex', fast: false, transport: 'http', requests: 4, measured: 4, inputTokens: 500, cacheReadTokens: 2000, cacheWriteTokens: 0, outputTokens: 90, promptBytes: 0, savedBytes: 0, optimizations: 0, rereads: 0, durationMs: 800, delegated: 0 },
			{ date: today, provider: 'muse', fast: false, transport: 'http', requests: 1, measured: 1, inputTokens: 77, cacheReadTokens: 333, cacheWriteTokens: 0, outputTokens: 44, promptBytes: 0, savedBytes: 0, optimizations: 0, rereads: 0, durationMs: 200, delegated: 0 },
		],
	};
	const renderFor = (provider) => loadMetricsComponent({ states: [true, snapshot, false, false, '', 'today', 'all', false] }).Comp({ provider, rpc: {}, t: (k) => k });

	// Antigravity must NOT absorb Claude/Codex/Muse counts.
	const agyTree = renderFor('antigravity');
	const agyText = textOf(agyTree);
	assert.equal(agyText.includes('agyMetricsCacheWriteTokens'), false);
	assert.equal(/1[.,]?234/.test(agyText), false);

	// Claude shows cacheWriteTokens and single Period filter (no ACP/CLI transport filter).
	const claudeTree = renderFor('claude');
	const claudeText = textOf(claudeTree);
	assert.ok(claudeText.includes('providerMetricsTitle'));
	assert.ok(claudeText.includes('providerMetricsDisclaimer'));
	assert.ok(claudeText.includes('agyMetricsCacheWriteTokens'));
	assert.ok(/1[.,]?234/.test(claudeText), 'Claude must render cacheWriteTokens');
	assert.equal(claudeText.includes('agyMetricsPromptBytes'), false);
	assert.equal(nodesOf(claudeTree).filter((n) => n.props.role === 'group' && n.props['aria-label']).length, 1);

	// Codex and Muse omit cacheWriteTokens and show only their own counts.
	const codexText = textOf(renderFor('codex'));
	assert.equal(codexText.includes('agyMetricsCacheWriteTokens'), false);
	assert.ok(/2[.,]?000/.test(codexText));
	const museText = textOf(renderFor('muse'));
	assert.equal(museText.includes('agyMetricsCacheWriteTokens'), false);
	assert.ok(museText.includes('333'));
});

test('HTTP provider cards show cache lost by cause with tokens and times; Antigravity does not', () => {
	const today = new Date().toISOString().slice(0, 10);
	const row = (provider, extra) => ({ date: today, provider, fast: false, transport: provider === 'antigravity' ? 'acp' : 'http', requests: 2, measured: 2, inputTokens: 1, outputTokens: 1, ...extra });
	const snapshot = { paused: false, storageError: false, days: [
		row('claude', { cacheLostPause: 3, cacheLostPauseTokens: 7654, cacheLostEffort: 1, cacheLostEffortTokens: 321 }),
		row('codex', {}),
		row('antigravity', {}),
	] };
	const nodesFor = (provider) => nodesOf(loadMetricsComponent({ states: [true, snapshot, false, false, '', 'today', 'all', false] }).Comp({ provider, rpc: {}, t: (k) => k }));
	const cell = (nodes, label) => { const tr = nodes.find((n) => n.tag === 'tr' && textOf(n).startsWith(label)); return tr && textOf(tr).slice(label.length); };
	const claude = nodesFor('claude');
	assert.match(cell(claude, 'providerMetricsLostPause'), /^7[.,]?654 \(3×\)$/u);
	assert.equal(cell(claude, 'providerMetricsLostEffort'), '321 (1×)');
	assert.equal(cell(claude, 'providerMetricsLostModel'), '0');
	assert.equal(cell(claude, 'providerMetricsLostOther'), '0');
	assert.ok(claude.some((n) => textOf(n) === 'providerMetricsLostHint'));
	assert.equal(cell(nodesFor('codex'), 'providerMetricsLostPause'), '0');
	assert.equal(nodesFor('antigravity').some((n) => textOf(n).startsWith('providerMetricsLost')), false);
	for (const key of ['Pause', 'Model', 'Effort', 'Other', 'Hint']) assert.equal([...client.matchAll(new RegExp(`providerMetricsLost${key}: "`, 'gu'))].length, 2, key);
});

test('SubscriptionsSection renders AgyMetricsPanel inside antigravity, codex, claude, and muse', () => {
	assert.match(client, /id === "antigravity" &&[^;]*\(AgyMetricsPanel,/u);
	assert.match(client, /id === "codex" \|\| id === "claude" \|\| id === "muse"[^;]*\(AgyMetricsPanel,/u);
});
