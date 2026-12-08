// utils/transactions.js: transaction support is detected from the deployment (hello), on a
// real standalone server and a real single-node replica set, with the old/new driver
// errors still recognised as a safety net.

const mongoose = require('mongoose');
const { startMemoryMongo, stopMemoryMongo } = require('./helpers/memory.mongo');
const {
  supportsTransactions,
  isTransactionUnsupportedError,
  runWithOptionalTransaction,
} = require('../utils/transactions');

jest.setTimeout(120000);

const Probe = mongoose.models.TxProbe || mongoose.model('TxProbe', new mongoose.Schema({ n: Number }));

afterEach(() => {
  jest.restoreAllMocks();
});

describe('on a standalone server (no transactions)', () => {
  beforeAll(async () => {
    await startMemoryMongo();
  });

  afterAll(async () => {
    await stopMemoryMongo();
  });

  it('reports transactions as unsupported', async () => {
    await expect(supportsTransactions()).resolves.toBe(false);
  });

  it('runs the work without a session and never starts one', async () => {
    const startSession = jest.spyOn(mongoose, 'startSession');
    const work = jest.fn(async (session) => {
      await Probe.create([{ n: 1 }], { session });
      return 'done';
    });

    await expect(runWithOptionalTransaction(work)).resolves.toBe('done');

    expect(work).toHaveBeenCalledTimes(1);
    expect(work).toHaveBeenCalledWith(null);
    expect(startSession).not.toHaveBeenCalled();
    expect(await Probe.countDocuments({ n: 1 })).toBe(1);
  });

  it('asks the server only once per connection', async () => {
    const admin = jest.spyOn(mongoose.connection.db, 'admin');

    await supportsTransactions();
    await supportsTransactions();
    await runWithOptionalTransaction(async () => null);

    expect(admin).not.toHaveBeenCalled(); // already cached by the tests above
  });
});

describe('on a replica set (transactions supported)', () => {
  beforeAll(async () => {
    await startMemoryMongo({ replSet: true });
  });

  afterAll(async () => {
    await stopMemoryMongo();
  });

  it('reports transactions as supported', async () => {
    await expect(supportsTransactions()).resolves.toBe(true);
  });

  it('runs the work in a real transaction: a failure rolls every write back', async () => {
    await Probe.deleteMany({});

    await expect(
      runWithOptionalTransaction(async (session) => {
        expect(session).not.toBeNull();
        await Probe.create([{ n: 2 }], { session });
        throw new Error('later step failed');
      })
    ).rejects.toThrow('later step failed');

    expect(await Probe.countDocuments({ n: 2 })).toBe(0);
  });

  it('commits the writes when the work succeeds', async () => {
    await runWithOptionalTransaction(async (session) => {
      await Probe.create([{ n: 3 }], { session });
    });

    expect(await Probe.countDocuments({ n: 3 })).toBe(1);
  });

  it('falls back to running without a transaction if starting one turns out to be unsupported', async () => {
    const unsupported = Object.assign(
      new Error('This MongoDB deployment does not support retryable writes. Please add retryWrites=false to your connection string.'),
      { name: 'MongoServerError' }
    );
    jest.spyOn(mongoose, 'startSession').mockResolvedValue({
      withTransaction: jest.fn().mockRejectedValue(unsupported),
      endSession: jest.fn().mockResolvedValue(undefined),
    });
    const work = jest.fn(async () => 'ran without a transaction');

    await expect(runWithOptionalTransaction(work)).resolves.toBe('ran without a transaction');
    expect(work).toHaveBeenLastCalledWith(null);
  });
});

describe('isTransactionUnsupportedError', () => {
  it.each([
    ['driver 7.1 (code 20)', { code: 20, codeName: 'IllegalOperation', message: 'Transaction numbers are only allowed on a replica set member or mongos' }],
    ['driver 7.9 (no code)', { message: 'This MongoDB deployment does not support retryable writes. Please add retryWrites=false to your connection string.' }],
    ['IllegalOperation by name only', { codeName: 'IllegalOperation', message: 'x' }],
  ])('recognises %s', (_label, error) => {
    expect(isTransactionUnsupportedError(error)).toBe(true);
  });

  it.each([
    ['a write conflict', { code: 112, codeName: 'WriteConflict', message: 'WriteConflict' }],
    ['a duplicate key', { code: 11000, message: 'E11000 duplicate key error' }],
    ['a plain error', new Error('Insufficient funds')],
    ['nothing', undefined],
  ])('does not treat %s as unsupported', (_label, error) => {
    expect(isTransactionUnsupportedError(error)).toBe(false);
  });
});
