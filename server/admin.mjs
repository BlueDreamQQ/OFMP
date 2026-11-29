#!/usr/bin/env node
/**
 * Admin helper for the collaboration service.
 *
 * Accounts created while OFMP_ADMIN_TOKEN is configured stay pending until an
 * administrator approves them. This script talks to the running service.
 *
 *   set OFMP_ADMIN_TOKEN=your-secret
 *   node server/admin.mjs list
 *   node server/admin.mjs approve alice
 *   node server/admin.mjs reject alice
 *
 * OFMP_SERVER_URL overrides the default http://127.0.0.1:8787.
 */
const token = process.env.OFMP_ADMIN_TOKEN || '';
const base = (process.env.OFMP_SERVER_URL || 'http://127.0.0.1:8787').replace(/\/+$/, '');
const [command, username] = process.argv.slice(2);

if (!token) {
  console.error('OFMP_ADMIN_TOKEN is not set. Export the same value the server uses.');
  process.exit(1);
}

async function call(path, method = 'GET') {
  const response = await fetch(base + path, {
    method,
    headers: { 'X-Admin-Token': token, 'Content-Type': 'application/json' },
    ...(method === 'POST' ? { body: '{}' } : {}),
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok) throw Error(payload?.error || `HTTP ${response.status}`);
  return payload;
}

const states = { approve: 'approved', reject: 'rejected', pending: 'pending' };

try {
  if (command === 'list') {
    const { members, approvalRequired } = await call('/api/admin/members');
    console.log(`server    : ${base}`);
    console.log(`approval  : ${approvalRequired ? 'required (new accounts stay pending)' : 'off (accounts are active immediately)'}`);
    console.log(`members   : ${members.length}`);
    console.log('');
    const rows = members.map(member => [
      String(member.username).padEnd(20),
      String(member.status).padEnd(10),
      String(member.files).padEnd(6),
      new Date(member.joinedAt || 0).toISOString().slice(0, 19).replace('T', ' '),
    ]);
    console.log('username            status     files  joined');
    for (const row of rows) console.log(row.join(' '));
  } else if (command === 'approve' || command === 'reject' || command === 'pending') {
    if (!username) throw Error(`usage: node server/admin.mjs ${command} <username>`);
    const response = await fetch(`${base}/api/admin/members/${encodeURIComponent(username)}`, {
      method: 'POST',
      headers: { 'X-Admin-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: states[command] }),
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok) throw Error(payload?.error || `HTTP ${response.status}`);
    console.log(`${payload.member.username} -> ${payload.member.status}`);
  } else {
    console.log('usage:');
    console.log('  node server/admin.mjs list');
    console.log('  node server/admin.mjs approve <username>');
    console.log('  node server/admin.mjs reject <username>');
    console.log('  node server/admin.mjs pending <username>');
    process.exit(command ? 2 : 0);
  }
} catch (error) {
  console.error('failed:', error.message);
  process.exit(1);
}
