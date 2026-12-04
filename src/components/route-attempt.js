/** Per-candidate capability lookup deadline shared by both selectors. */
export const RESOLVE_TIMEOUT_MS = 8000;

export function declaresReasoningEffort(info, effort) {
	return info?.reasoning?.efforts?.some(entry => entry.id === effort) === true;
}

export function linkedController(userSignal, ms) {
	const linked = new AbortController();
	const timer = setTimeout(() => {
		try { linked.abort(new Error('timeout')); } catch { /* never throws */ }
	}, ms);
	const onUserAbort = () => {
		clearTimeout(timer);
		try { linked.abort(userSignal?.reason); } catch { /* never throws */ }
	};
	if (userSignal?.aborted) {
		clearTimeout(timer);
		try { linked.abort(userSignal.reason); } catch { /* never throws */ }
	} else {
		userSignal?.addEventListener?.('abort', onUserAbort, { once: true });
	}
	return {
		signal: linked.signal,
		dispose: () => {
			clearTimeout(timer);
			userSignal?.removeEventListener?.('abort', onUserAbort);
		}
	};
}

/** Await a promise while honoring abort: a provider that ignores the signal can
 * neither hang the turn nor leak an unhandled rejection. */
export async function awaitWithAbort(promise, abortSignal, userSignal) {
	if (userSignal?.aborted) throw { code: 'user-abort' };
	if (!abortSignal) return promise;
	if (abortSignal.aborted) {
		if (userSignal?.aborted) throw { code: 'user-abort' };
		throw { code: 'timeout' };
	}
	let onAbort;
	const guard = new Promise((_, reject) => {
		onAbort = () => {
			if (userSignal?.aborted) reject({ code: 'user-abort' });
			else reject({ code: 'timeout' });
		};
		abortSignal.addEventListener('abort', onAbort, { once: true });
	});
	const tracked = Promise.resolve(promise).then(
		(value) => ({ settled: 'value', value }),
		(error) => ({ settled: 'error', error })
	);
	tracked.then(() => {}, () => {});
	try {
		const raced = await Promise.race([tracked, guard.then(() => ({ settled: 'abort' }))]);
		if (raced?.settled === 'abort') {
			if (userSignal?.aborted) throw { code: 'user-abort' };
			throw { code: 'timeout' };
		}
		if (raced.settled === 'error') throw raced.error;
		return raced.value;
	} finally {
		abortSignal.removeEventListener('abort', onAbort);
	}
}
