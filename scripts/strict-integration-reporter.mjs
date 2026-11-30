import { tap } from 'node:test/reporters';

// An empty/filtered file can count as one passing test in Node's outer TAP
// summary. Per-file events report how many scenarios actually ran instead.
export default async function* strictReporter(source) {
	const files = [];
	let suite;
	async function* count() {
		for await (const event of source) {
			if (event.type === 'test:summary') {
				const { file, counts } = event.data;
				if (file) files.push(counts.passed);
				else suite = counts;
			}
			yield event;
		}
	}
	yield* tap(count());
	yield `# DSH strict integration summary: ${JSON.stringify({ files, suite })}\n`;
}
