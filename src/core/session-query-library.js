const QUERY_PACKAGE = '@deepseek-ai/dsh-session-query';

// Loader resolves against the root config. An external config can be outside
// the profile scope where DSH maps this native library for installed plugins.
export async function loadSessionQueryLibrary(loader) {
  try {
    return await loader.import(QUERY_PACKAGE);
  } catch (error) {
    // Match the missing specifier, not a package name in the importer path.
    if (error?.code !== 'ERR_MODULE_NOT_FOUND') throw error;
    const missing = /^Cannot find (?:package|module) (['"])([^'"]+)\1/u.exec(error.message)?.[2];
    if (missing !== QUERY_PACKAGE) throw error;
    try { return await import(QUERY_PACKAGE); }
    catch (localError) {
      if (localError?.code !== 'ERR_MODULE_NOT_FOUND') throw localError;
      // Keep both diagnostics when the local copy lacks an internal module.
      if (error.cause === undefined && Object.isExtensible(error)) {
        Object.defineProperty(error, 'cause', { value: localError, configurable: true });
      }
      throw error;
    }
  }
}
