const mongoose = require('mongoose');

// Multi-document transactions need a replica set member or a mongos. A standalone mongod
// (local development, the test suite's default in-memory server) has neither, and the
// services then run their steps without a transaction, relying on their own undo logic.
//
// Support is decided by asking the server once per connection (hello: a replica set
// member reports setName, a mongos reports msg 'isdbgrid') instead of starting a
// transaction and recognising the error text, which differs between driver versions:
//   driver 7.1: MongoServerError code 20 (IllegalOperation)
//               "Transaction numbers are only allowed on a replica set member or mongos"
//   driver 7.9: MongoServerError with no code
//               "This MongoDB deployment does not support retryable writes. ..."
// Those errors are still recognised as a safety net (see isTransactionUnsupportedError).

const ILLEGAL_OPERATION = 20;

// Keyed by the connection's MongoClient, so a reconnect (new client) is checked again.
const supportByClient = new WeakMap();

function getClient(connection) {
  try {
    return typeof connection.getClient === 'function' ? connection.getClient() : null;
  } catch {
    return null;
  }
}

async function supportsTransactions(connection = mongoose.connection) {
  if (!connection || connection.readyState !== 1 || !connection.db) return false;

  const client = getClient(connection);
  if (client && supportByClient.has(client)) return supportByClient.get(client);

  let supported;
  try {
    const hello = await connection.db.admin().command({ hello: 1 });
    supported = Boolean(hello?.setName) || hello?.msg === 'isdbgrid';
  } catch {
    // Unknown (e.g. a transient failure): don't cache, and use the path that works everywhere.
    return false;
  }

  if (client) supportByClient.set(client, supported);
  return supported;
}

function isTransactionUnsupportedError(error) {
  if (!error) return false;
  if (error.code === ILLEGAL_OPERATION || error.codeName === 'IllegalOperation') return true;

  const message = String(error.message || '').toLowerCase();
  return message.includes('does not support retryable writes')
    || message.includes('transaction numbers are only allowed');
}

// Runs work(session) inside a transaction when the deployment supports one, otherwise
// work(null). If starting the transaction fails because transactions turn out to be
// unsupported, the work is run once more without one (nothing was committed).
async function runWithOptionalTransaction(work, { connection = mongoose.connection } = {}) {
  if (typeof mongoose.startSession !== 'function' || !(await supportsTransactions(connection))) {
    return work(null);
  }

  const session = await mongoose.startSession();
  try {
    if (typeof session.withTransaction !== 'function') {
      return await work(session);
    }

    let result;
    try {
      await session.withTransaction(async () => {
        result = await work(session);
      });
      return result;
    } catch (error) {
      if (isTransactionUnsupportedError(error)) {
        const client = getClient(connection);
        if (client) supportByClient.set(client, false);
        return work(null);
      }
      throw error;
    }
  } finally {
    if (typeof session.endSession === 'function') {
      await session.endSession();
    }
  }
}

module.exports = {
  supportsTransactions,
  isTransactionUnsupportedError,
  runWithOptionalTransaction,
};
