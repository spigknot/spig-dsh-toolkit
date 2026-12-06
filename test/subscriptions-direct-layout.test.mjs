/**
 * Contract guard for the Direct/Providers settings layout.
 *
 * Three regressions this locks down:
 * - a `flex-basis` on a grid child inside the card's column flex container
 *   rendered as 24rem of empty height after the last quota graph;
 * - the Providers tabs repeated the category rationale and a per-provider
 *   method note above the accounts, instead of the account count alone;
 * - the rotation switch carried a paragraph of explanation under it.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const client = readFileSync(join(root, 'components', 'subscriptions', 'lib', 'client.js'), 'utf8');

/** The section body, from the rotating-switch helper to the end of the section component. */
function sectionSource() {
	const start = client.indexOf('function AgyFixSwitch(');
	const end = client.indexOf('function singleFit(');
	assert.ok(start !== -1 && end > start, 'the section component must exist in the bundle');
	const source = client.slice(start, end);
	assert.ok(source.includes('function SubscriptionsSection('), 'the slice must reach the section component');
	return source;
}

describe('subscriptions settings layout: no leftover empty space', () => {
	it('never sets a flex-basis on a block inside the card column', () => {
		// A column flex container turns `flex-basis` into a *height*; 24rem of it
		// is the blank area that followed the last quota graph.
		const basis = Array.from(client.matchAll(/flex: "0 1 [0-9.]+rem"/gu), ([match]) => match);
		assert.deepEqual(basis, [], `card blocks must size to their content, found: ${basis.join(', ')}`);
	});

	it('keeps the toggles directly under the account content', () => {
		const source = sectionSource();
		for (const marker of ['id === "codex" &&', 'status?.rotationAllowed === true']) {
			assert.ok(source.includes(marker), `${marker} must still render a switch`);
		}
		assert.doesNotMatch(source, /flex: "0 1 [0-9.]+rem"/u, 'no fixed basis inside the section body');
	});
});

describe('subscriptions settings layout: provider header shows the account count only', () => {
	it('drops the category suffix from the provider status line', () => {
		const source = sectionSource();
		assert.doesNotMatch(source, /providerCategoryDirect" : "providerCategoryProviders"\s*\]/u, 'the status line must not append the category');
	});

	it('renders no rationale paragraph above Provider accounts', () => {
		const source = sectionSource();
		for (const key of ['directProvidersHint', 'commandcodeHint', 'opencodeHint']) {
			assert.ok(!source.includes(key), `${key} must not render in the section`);
		}
		for (const key of ['directProvidersHint', 'commandcodeHint', 'opencodeHint']) {
			assert.equal(client.split(`${key}:`).length - 1, 0, `${key} copy must be removed from both dictionaries`);
		}
	});
});

describe('subscriptions settings layout: rotation switch is label-only', () => {
	it('passes no hint under the account rotation switch', () => {
		const source = sectionSource();
		const rotation = source.slice(source.indexOf('labelKey: "accountRotationLabel"') - 400, source.indexOf('labelKey: "accountRotationLabel"') + 200);
		assert.ok(rotation.includes('accountRotationLabel'), 'the rotation switch must still exist');
		assert.ok(/hintKey: null/u.test(rotation), `rotation switch must carry no hint text, got: ${rotation.slice(0, 200)}`);
	});

	it('removes the rotation explanation copy from both dictionaries', () => {
		assert.equal(client.split('accountRotationHint').length - 1, 0, 'accountRotationHint must be removed');
	});
});

describe('subscriptions settings layout: Antigravity copy stays short', () => {
	function en(key) {
		const match = new RegExp(`${key}: "([^"\\n]+)"`, 'u').exec(client);
		assert.ok(match, `${key} must exist`);
		return match[1];
	}

	it('states the transport rationale in one short sentence per mode', () => {
		assert.ok(en('agyTransportAcpHint').length <= 105, `acp hint too long: ${en('agyTransportAcpHint')}`);
		assert.ok(en('agyTransportHint').length <= 130, `overlay hint too long: ${en('agyTransportHint')}`);
	});

	it('keeps the tool bridge hint to a single concise line', () => {
		const hint = en('agyToolBridgeHint');
		assert.ok(hint.length <= 110, `bridge hint too long: ${hint}`);
		assert.match(hint, /DSH/iu);
		assert.match(hint, /blocked/iu);
	});
});
