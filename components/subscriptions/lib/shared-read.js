/**
 * Share file reads between concurrent readers without ever serving stale data.
 *
 * Opening one page resolves hundreds of models across accounts, and each one
 * read and parsed the whole auth store. A caller only joins a read that has NOT
 * started yet, so every result reflects the file at or after the call: a write
 * that finished before the call is always visible. There is no time-based cache.
 *
 * @param load - reads `key` from storage; it must start reading synchronously.
 * @returns a reader; results are shared, so callers must not mutate them.
 */
export function createSharedReader(load) {
  const flights = new Map();
  function start(key) {
    const flight = { active: undefined, queued: undefined };
    flights.set(key, flight);
    flight.active = Promise.resolve(load(key));
    const release = () => {
      if (flights.get(key) === flight && flight.queued === undefined) flights.delete(key);
    };
    flight.active.then(release, release);
    return flight.active;
  }
  return function read(key) {
    const flight = flights.get(key);
    if (flight === undefined) return start(key);
    const next = () => start(key);
    flight.queued ??= flight.active.then(next, next);
    return flight.queued;
  };
}

/** Reuse the parsed value only while the text is byte-for-byte the same. */
export function createParseMemo(parse) {
  let last;
  return (text, key) => {
    if (last !== undefined && last.key === key && last.text === text) return last.value;
    const value = parse(text, key);
    last = { key, text, value };
    return value;
  };
}
