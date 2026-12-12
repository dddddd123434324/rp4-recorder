'use strict';

const TRANSIENT_LOCK_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

/**
 * Windows antivirus, indexers and sync clients briefly open new files without delete
 * sharing, which makes rename/unlink fail with EPERM/EBUSY/EACCES for a few hundred ms.
 * Retries those codes with a short exponential backoff (about 1.5 s in total by default)
 * before treating the operation as failed. Any other error is thrown at once.
 */
async function retryTransient(operation, { attempts = 6, delayMs = 50 } = {}) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (attempt >= attempts || !TRANSIENT_LOCK_CODES.has(error?.code)) throw error;
      await new Promise((resolve) => setTimeout(resolve, delayMs * 2 ** (attempt - 1)));
    }
  }
}

module.exports = { retryTransient, TRANSIENT_LOCK_CODES };
