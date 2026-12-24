// Safety rail: the test suite may ONLY ever talk to a local, throw-away database.
// Tests clear collections (User, Transaction, ...); pointed at Atlas that would wipe real data.
const mongoose = require('mongoose');

// Tests never need the real connection string, so make sure nothing can pick it up.
delete process.env.MONGO_URI;
delete process.env.MONGODB_URI;

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

function assertLocalUri(uri) {
  let hosts;
  try {
    hosts = String(uri).replace(/^mongodb(\+srv)?:\/\//, '').replace(/\/.*$/, '').replace(/^[^@]*@/, '').split(',');
  } catch { hosts = []; }
  const bad = hosts.filter((h) => !LOOPBACK.has(h.replace(/:\d+$/, '')));
  if (!hosts.length || bad.length || /\+srv/.test(String(uri)) || /mongodb\.net/i.test(String(uri))) {
    throw new Error('REFUSING to run tests: database URI is not a local in-memory server.');
  }
}

async function connectTestDb(uri, dbName) {
  assertLocalUri(uri);
  if (!/^payflex_test/.test(dbName)) throw new Error('REFUSING to run tests: unexpected database name.');
  if (mongoose.connection.readyState !== 0) {
    throw new Error('REFUSING to run tests: mongoose is already connected somewhere else.');
  }
  await mongoose.connect(uri, { dbName });
  assertLocalUri(`mongodb://${mongoose.connection.host}:${mongoose.connection.port}`);
}

module.exports = { connectTestDb, assertLocalUri };
