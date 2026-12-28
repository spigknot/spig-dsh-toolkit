import test from 'node:test';
import assert from 'node:assert/strict';
import { createCacheWatch, toDay } from '../src/components/operations/samples.js';
import { fastViews } from '../src/components/operations/agy-fast.js';
import { renderFastView } from '../src/core/agy-fast-view.js';

test('samples: accepts all subscription providers with http transport', () => {
	const providers = ['codex', 'claude', 'grok', 'copilot', 'muse', 'aistudio', 'opencode', 'commandcode', 'opengateway', 'liquid'];
	const watch = createCacheWatch();
	for (const provider of providers) {
		const day = toDay({ provider, transport: 'http', inputTokens: 100, outputTokens: 50, cacheReadTokens: 80, requestedAt: Date.now() }, Date.now(), watch);
		assert.equal(day?.provider, provider);
		assert.equal(day?.cacheReadTokens, 80);
	}
});

test('agy-fast: water-filling allocates spare bytes from tiny siblings to large results', () => {
	const makeBig = (needle) => Array.from({ length: 240 }, (_, i) => `${i + 1}: const line_${i} = '${i % 20 === 0 ? needle : 'padding_text_for_budget_test_1234567890'}';`).join('\n');
	const bigText = makeBig('targetSymbol');
	const tinyText = '1: export const tiny = 1;\n2: export const ok = 2;';
	const calls = [
		{ id: 'agy_fast_read_000000000001', name: 'read', arguments: JSON.stringify({ file_path: 'a.js' }) },
		{ id: 'agy_fast_read_000000000002', name: 'read', arguments: JSON.stringify({ file_path: 'b.js' }) },
		{ id: 'agy_fast_read_000000000003', name: 'read', arguments: JSON.stringify({ file_path: 'c.js' }) },
		{ id: 'agy_fast_read_000000000004', name: 'read', arguments: JSON.stringify({ file_path: 'd.js' }) },
		{ id: 'agy_fast_read_000000000005', name: 'read', arguments: JSON.stringify({ file_path: 'e.js' }) },
	];
	const results = [
		{ id: 'agy_fast_read_000000000001', text: bigText },
		{ id: 'agy_fast_read_000000000002', text: tinyText },
		{ id: 'agy_fast_read_000000000003', text: tinyText },
		{ id: 'agy_fast_read_000000000004', text: tinyText },
		{ id: 'agy_fast_read_000000000005', text: tinyText },
	];
	const views = fastViews({ ask: 'Inspect targetSymbol', names: ['read'], calls, results });
	const bigView = views.find((v) => v.id === 'agy_fast_read_000000000001');
	assert.ok(bigView, 'expected a view for the large result');
	const rendered = renderFastView(bigText, bigView);
	// With naive 16384 / 5 = 3276 bytes, rendered would be <= 3276 bytes.
	// Water-filling redistributes spare bytes from the 4 tiny siblings so rendered > 4500 bytes.
	assert.ok(Buffer.byteLength(rendered, 'utf8') > 4500, `expected water-filled view > 4500 bytes, got ${Buffer.byteLength(rendered, 'utf8')}`);
});
