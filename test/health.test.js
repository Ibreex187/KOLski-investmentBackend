// GET /health reports the database state and which live-quote provider is configured,
// without ever exposing a key.

const request = require('supertest');
const app = require('../app');

describe('GET /health', () => {
  const originalKey = process.env.FINNHUB_API_KEY;

  afterEach(() => {
    if (originalKey === undefined) delete process.env.FINNHUB_API_KEY;
    else process.env.FINNHUB_API_KEY = originalKey;
  });

  it('reports alphavantage when no Finnhub key is set', async () => {
    delete process.env.FINNHUB_API_KEY;

    const res = await request(app).get('/health');

    expect(res.statusCode).toBe(200);
    expect(res.body.services.quotes).toBe('alphavantage');
  });

  it('reports finnhub when a key is set, and never the key itself', async () => {
    process.env.FINNHUB_API_KEY = 'fh-secret-key-in-health-test';

    const res = await request(app).get('/health');

    expect(res.body.services.quotes).toBe('finnhub');
    expect(JSON.stringify(res.body)).not.toContain('fh-secret-key-in-health-test');
  });
});
