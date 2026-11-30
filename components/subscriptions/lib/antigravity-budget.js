// Limits apply to the final UTF-8 text, not tokens or JSON frame bytes.
export const AGY_TEXT_LIMITS = Object.freeze({ acp: 150_000, 'stream-json': 180_000 });
export const utf8Bytes = (text) => Buffer.byteLength(text, 'utf8');

export function measureAgyText(text, transport, limitBytes = AGY_TEXT_LIMITS[transport]) {
	if (!Object.hasOwn(AGY_TEXT_LIMITS, transport) || typeof text !== 'string' || !Number.isSafeInteger(limitBytes) || limitBytes < 1) {
		throw new TypeError('invalid agy text budget');
	}
	const textBytes = utf8Bytes(text);
	return { textBytes, limitBytes, fits: textBytes <= limitBytes };
}
