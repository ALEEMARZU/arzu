// server.js
// Zero-dependency Node.js backend for the Gym Fees Management System.
// Uses only Node's built-in http, fs, crypto and node:sqlite modules,
// so "node server.js" is all that's needed to run it (Node 22+).

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { db, init, hashPassword, verifyPassword } = require('./db');

init();

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');

// ---------- Simple in-memory session store ----------
// sessionId -> { user_id, username, full_name, role }
const sessions = new Map();
const FAILED_LOGIN = new Map(); // username -> { count, lockedUntil }
const MAX_ATTEMPTS = 5;
const LOCK_MS = 2 * 60 * 1000; // 2 minutes

function newSessionId() {
  return crypto.randomBytes(24).toString('hex');
}

function parseCookies(req) {
  const header = req.headers.cookie;
  const out = {};
  if (!header) return out;
  header.split(';').forEach((pair) => {
    const idx = pair.indexOf('=');
    if (idx === -1) return;
    const k = pair.slice(0, idx).trim();
    const v = pair.slice(idx + 1).trim();
    out[k] = decodeURIComponent(v);
  });
  return out;
}

function getSession(req) {
  const cookies = parseCookies(req);
  const sid = cookies.sid;
  if (!sid) return null;
  return sessions.get(sid) ? { sid, ...sessions.get(sid) } : null;
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 5 * 1024 * 1024) req.destroy(); // 5MB guard
    });
    req.on('end', () => {
      if (!data) return resolve({});
      try {
        resolve(JSON.parse(data));
      } catch (e) {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

// ---------- Auth helpers ----------
function requireAuth(req, res) {
  const session = getSession(req);
  if (!session) {
    sendJson(res, 401, { error: 'Not authenticated' });
    return null;
  }
  return session;
}

function requireRole(session, res, ...roles) {
  if (!roles.includes(session.role)) {
    sendJson(res, 403, { error: 'You do not have permission to do this' });
    return false;
  }
  return true;
}

// ---------- Validation helpers ----------
function isValidPhone(v) {
  return /^[0-9+\-\s()]{7,15}$/.test(v || '');
}

// ---------- Static file serving ----------
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function serveStatic(req, res, urlPath) {
  let filePath = urlPath === '/' ? '/index.html' : urlPath;
  filePath = path.normalize(filePath).replace(/^(\.\.[/\\])+/, '');
  const fullPath = path.join(PUBLIC_DIR, filePath);
  if (!fullPath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }
  fs.readFile(fullPath, (err, content) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('Not found');
    }
    const ext = path.extname(fullPath);
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    res.end(content);
  });
}

// ---------- Business logic helpers ----------

// Compute what a member currently owes based on their plan and payment history.
// Simplified model: each payment row records the amount paid toward a billing
// period and the due_amount remaining for that period. "Currently due" is the
// due_amount on the member's most recent payment, or the full plan fee if the
// member has never made a payment yet.
function computeMemberDue(memberId) {
  const member = db.prepare('SELECT * FROM member WHERE member_id = ?').get(memberId);
  if (!member) return null;
  const plan = member.plan_id
    ? db.prepare('SELECT * FROM membership_plan WHERE plan_id = ?').get(member.plan_id)
    : null;
  const lastPayment = db
    .prepare('SELECT * FROM payment WHERE member_id = ? ORDER BY payment_date DESC, payment_id DESC LIMIT 1')
    .get(memberId);

  if (lastPayment) {
    return { due: Number(lastPayment.due_amount) || 0, planFee: plan ? Number(plan.fee_amount) : 0 };
  }
  return { due: plan ? Number(plan.fee_amount) : 0, planFee: plan ? Number(plan.fee_amount) : 0 };
}

function memberWithExtras(row) {
  const plan = row.plan_id
    ? db.prepare('SELECT plan_name, fee_amount, duration_months FROM membership_plan WHERE plan_id = ?').get(row.plan_id)
    : null;
  const dueInfo = computeMemberDue(row.member_id);
  return {
    ...row,
    plan_name: plan ? plan.plan_name : null,
    fee_amount: plan ? plan.fee_amount : null,
    due_amount: dueInfo ? dueInfo.due : 0,
  };
}

// ---------- Route handlers ----------
const routes = [];
function route(method, pattern, handler) {
  routes.push({ method, pattern, handler });
}

function matchRoute(method, pathname) {
  for (const r of routes) {
    if (r.method !== method) continue;
    const parts = r.pattern.split('/').filter(Boolean);
    const urlParts = pathname.split('/').filter(Boolean);
    if (parts.length !== urlParts.length) continue;
    const params = {};
    let ok = true;
    for (let i = 0; i < parts.length; i++) {
      if (parts[i].startsWith(':')) {
        params[parts[i].slice(1)] = decodeURIComponent(urlParts[i]);
      } else if (parts[i] !== urlParts[i]) {
        ok = false;
        break;
      }
    }
    if (ok) return { handler: r.handler, params };
  }
  return null;
}

// ----- Module 1: Login -----
route('POST', '/api/login', async (req, res) => {
  const body = await readBody(req);
  const { username, password } = body;
  if (!username || !password) return sendJson(res, 400, { error: 'Username and password are required' });

  const lock = FAILED_LOGIN.get(username);
  if (lock && lock.lockedUntil && lock.lockedUntil > Date.now()) {
    const secs = Math.ceil((lock.lockedUntil - Date.now()) / 1000);
    return sendJson(res, 423, { error: `Too many failed attempts. Try again in ${secs}s.` });
  }

  const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
  if (!user || !verifyPassword(password, user.password)) {
    const entry = FAILED_LOGIN.get(username) || { count: 0, lockedUntil: 0 };
    entry.count += 1;
    if (entry.count >= MAX_ATTEMPTS) {
      entry.lockedUntil = Date.now() + LOCK_MS;
      entry.count = 0;
    }
    FAILED_LOGIN.set(username, entry);
    return sendJson(res, 401, { error: 'Invalid username or password' });
  }

  FAILED_LOGIN.delete(username);
  const sid = newSessionId();
  sessions.set(sid, {
    user_id: user.user_id,
    username: user.username,
    full_name: user.full_name,
    role: user.role,
  });
  res.setHeader('Set-Cookie', `sid=${sid}; HttpOnly; Path=/; SameSite=Strict; Max-Age=28800`);
  sendJson(res, 200, { username: user.username, full_name: user.full_name, role: user.role });
});

route('POST', '/api/logout', async (req, res) => {
  const cookies = parseCookies(req);
  if (cookies.sid) sessions.delete(cookies.sid);
  res.setHeader('Set-Cookie', 'sid=; HttpOnly; Path=/; Max-Age=0');
  sendJson(res, 200, { ok: true });
});

route('GET', '/api/session', async (req, res) => {
  const session = getSession(req);
  if (!session) return sendJson(res, 200, { authenticated: false });
  sendJson(res, 200, {
    authenticated: true,
    username: session.username,
    full_name: session.full_name,
    role: session.role,
  });
});

// ----- Membership plans (used by Add Member + Reports) -----
route('GET', '/api/plans', async (req, res) => {
  if (!requireAuth(req, res)) return;
  const plans = db.prepare('SELECT * FROM membership_plan ORDER BY duration_months').all();
  sendJson(res, 200, plans);
});

// ----- Module 2 & 3: Add Member / Member Details -----
route('GET', '/api/members', async (req, res, params, query) => {
  if (!requireAuth(req, res)) return;
  const search = (query.search || '').trim();
  let rows;
  if (search) {
    const like = `%${search}%`;
    rows = db
      .prepare(
        `SELECT * FROM member WHERE CAST(member_id AS TEXT) LIKE ? OR name LIKE ? OR contact_number LIKE ? ORDER BY member_id DESC`
      )
      .all(like, like, like);
  } else {
    rows = db.prepare('SELECT * FROM member ORDER BY member_id DESC').all();
  }
  sendJson(res, 200, rows.map(memberWithExtras));
});

route('GET', '/api/members/:id', async (req, res, params) => {
  if (!requireAuth(req, res)) return;
  const row = db.prepare('SELECT * FROM member WHERE member_id = ?').get(params.id);
  if (!row) return sendJson(res, 404, { error: 'Member not found' });
  sendJson(res, 200, memberWithExtras(row));
});

route('POST', '/api/members', async (req, res) => {
  const session = requireAuth(req, res);
  if (!session) return;
  const body = await readBody(req);
  const { name, age, gender, contact_number, address, plan_id, joining_date } = body;

  if (!name || !age || !gender || !contact_number || !address || !plan_id || !joining_date) {
    return sendJson(res, 400, { error: 'All fields are required' });
  }
  if (!isValidPhone(contact_number)) {
    return sendJson(res, 400, { error: 'Contact number is not a valid phone number' });
  }
  if (!['Male', 'Female', 'Other'].includes(gender)) {
    return sendJson(res, 400, { error: 'Gender must be Male, Female, or Other' });
  }
  const plan = db.prepare('SELECT * FROM membership_plan WHERE plan_id = ?').get(plan_id);
  if (!plan) return sendJson(res, 400, { error: 'Selected membership plan does not exist' });

  const result = db
    .prepare(
      `INSERT INTO member (name, age, gender, contact_number, address, plan_id, joining_date, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'Active')`
    )
    .run(name, age, gender, contact_number, address, plan_id, joining_date);

  const row = db.prepare('SELECT * FROM member WHERE member_id = ?').get(result.lastInsertRowid);
  sendJson(res, 201, memberWithExtras(row));
});

route('PUT', '/api/members/:id', async (req, res, params) => {
  const session = requireAuth(req, res);
  if (!session) return;
  const existing = db.prepare('SELECT * FROM member WHERE member_id = ?').get(params.id);
  if (!existing) return sendJson(res, 404, { error: 'Member not found' });

  const body = await readBody(req);
  const fields = ['name', 'age', 'gender', 'contact_number', 'address', 'plan_id', 'joining_date', 'status'];
  const updated = { ...existing };
  for (const f of fields) {
    if (body[f] !== undefined && body[f] !== '') updated[f] = body[f];
  }
  if (updated.contact_number && !isValidPhone(updated.contact_number)) {
    return sendJson(res, 400, { error: 'Contact number is not a valid phone number' });
  }
  if (updated.status && !['Active', 'Inactive'].includes(updated.status)) {
    return sendJson(res, 400, { error: 'Status must be Active or Inactive' });
  }

  db.prepare(
    `UPDATE member SET name=?, age=?, gender=?, contact_number=?, address=?, plan_id=?, joining_date=?, status=? WHERE member_id=?`
  ).run(
    updated.name,
    updated.age,
    updated.gender,
    updated.contact_number,
    updated.address,
    updated.plan_id,
    updated.joining_date,
    updated.status,
    params.id
  );

  const row = db.prepare('SELECT * FROM member WHERE member_id = ?').get(params.id);
  sendJson(res, 200, memberWithExtras(row));
});

route('DELETE', '/api/members/:id', async (req, res, params) => {
  const session = requireAuth(req, res);
  if (!session) return;
  if (!requireRole(session, res, 'Admin')) return;
  const existing = db.prepare('SELECT * FROM member WHERE member_id = ?').get(params.id);
  if (!existing) return sendJson(res, 404, { error: 'Member not found' });
  // Deactivate rather than hard-delete, to preserve payment history integrity
  db.prepare("UPDATE member SET status = 'Inactive' WHERE member_id = ?").run(params.id);
  sendJson(res, 200, { ok: true, member_id: Number(params.id), status: 'Inactive' });
});

// ----- Module 4: Fee Payment -----
route('GET', '/api/members/:id/payments', async (req, res, params) => {
  if (!requireAuth(req, res)) return;
  const rows = db
    .prepare(
      `SELECT p.*, u.full_name AS received_by_name
       FROM payment p LEFT JOIN users u ON u.user_id = p.received_by
       WHERE p.member_id = ? ORDER BY p.payment_date DESC, p.payment_id DESC`
    )
    .all(params.id);
  sendJson(res, 200, rows);
});

route('POST', '/api/payments', async (req, res) => {
  const session = requireAuth(req, res);
  if (!session) return;
  const body = await readBody(req);
  const { member_id, amount_paid, payment_date, payment_mode, billing_period } = body;

  if (!member_id || amount_paid === undefined || !payment_date || !payment_mode || !billing_period) {
    return sendJson(res, 400, { error: 'All payment fields are required' });
  }
  if (!['Cash', 'Card', 'UPI', 'Online'].includes(payment_mode)) {
    return sendJson(res, 400, { error: 'Invalid payment mode' });
  }
  const member = db.prepare('SELECT * FROM member WHERE member_id = ?').get(member_id);
  if (!member) return sendJson(res, 404, { error: 'Member not found' });

  const plan = member.plan_id
    ? db.prepare('SELECT * FROM membership_plan WHERE plan_id = ?').get(member.plan_id)
    : null;
  const planFee = plan ? Number(plan.fee_amount) : 0;

  // Due for THIS billing period = plan fee minus what's paid so far for that period
  const alreadyPaidThisPeriod = db
    .prepare('SELECT COALESCE(SUM(amount_paid),0) AS s FROM payment WHERE member_id = ? AND billing_period = ?')
    .get(member_id, billing_period).s;

  const totalPaidThisPeriod = Number(alreadyPaidThisPeriod) + Number(amount_paid);
  const dueAmount = Math.max(0, +(planFee - totalPaidThisPeriod).toFixed(2));

  const result = db
    .prepare(
      `INSERT INTO payment (member_id, amount_paid, payment_date, payment_mode, billing_period, due_amount, received_by)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run(member_id, amount_paid, payment_date, payment_mode, billing_period, dueAmount, session.user_id);

  const row = db
    .prepare(
      `SELECT p.*, u.full_name AS received_by_name FROM payment p LEFT JOIN users u ON u.user_id = p.received_by WHERE p.payment_id = ?`
    )
    .get(result.lastInsertRowid);
  sendJson(res, 201, row);
});

route('GET', '/api/payments/:id/receipt', async (req, res, params) => {
  if (!requireAuth(req, res)) return;
  const payment = db
    .prepare(
      `SELECT p.*, u.full_name AS received_by_name FROM payment p LEFT JOIN users u ON u.user_id = p.received_by WHERE p.payment_id = ?`
    )
    .get(params.id);
  if (!payment) return sendJson(res, 404, { error: 'Payment not found' });
  const member = db.prepare('SELECT * FROM member WHERE member_id = ?').get(payment.member_id);
  sendJson(res, 200, { payment, member });
});

// ----- Module 5: Reports -----
route('GET', '/api/reports/collection', async (req, res, params, query) => {
  if (!requireAuth(req, res)) return;
  const from = query.from || '0000-01-01';
  const to = query.to || '9999-12-31';
  const rows = db
    .prepare(
      `SELECT p.*, m.name AS member_name FROM payment p JOIN member m ON m.member_id = p.member_id
       WHERE p.payment_date BETWEEN ? AND ? ORDER BY p.payment_date`
    )
    .all(from, to);
  const total = rows.reduce((sum, r) => sum + Number(r.amount_paid), 0);
  sendJson(res, 200, { from, to, total: +total.toFixed(2), count: rows.length, rows });
});

route('GET', '/api/reports/pending', async (req, res) => {
  if (!requireAuth(req, res)) return;
  const members = db.prepare("SELECT * FROM member WHERE status = 'Active'").all();
  const pending = members
    .map(memberWithExtras)
    .filter((m) => m.due_amount > 0)
    .sort((a, b) => b.due_amount - a.due_amount);
  sendJson(res, 200, pending);
});

route('GET', '/api/reports/active', async (req, res, params, query) => {
  if (!requireAuth(req, res)) return;
  let rows;
  if (query.plan_id) {
    rows = db.prepare("SELECT * FROM member WHERE status = 'Active' AND plan_id = ? ORDER BY name").all(query.plan_id);
  } else {
    rows = db.prepare("SELECT * FROM member WHERE status = 'Active' ORDER BY name").all();
  }
  sendJson(res, 200, rows.map(memberWithExtras));
});

route('GET', '/api/reports/export', async (req, res, params, query) => {
  if (!requireAuth(req, res)) return;
  const type = query.type || 'active';
  let rows = [];
  let header = [];
  if (type === 'active') {
    rows = db.prepare("SELECT * FROM member WHERE status='Active' ORDER BY name").all().map(memberWithExtras);
    header = ['member_id', 'name', 'plan_name', 'contact_number', 'joining_date', 'due_amount'];
  } else if (type === 'pending') {
    rows = db.prepare("SELECT * FROM member WHERE status='Active'").all().map(memberWithExtras).filter((m) => m.due_amount > 0);
    header = ['member_id', 'name', 'plan_name', 'contact_number', 'due_amount'];
  } else if (type === 'collection') {
    const from = query.from || '0000-01-01';
    const to = query.to || '9999-12-31';
    rows = db
      .prepare(
        `SELECT p.payment_id, m.name AS member_name, p.amount_paid, p.payment_date, p.payment_mode, p.billing_period
         FROM payment p JOIN member m ON m.member_id = p.member_id WHERE p.payment_date BETWEEN ? AND ? ORDER BY p.payment_date`
      )
      .all(from, to);
    header = ['payment_id', 'member_name', 'amount_paid', 'payment_date', 'payment_mode', 'billing_period'];
  }
  const csvLines = [header.join(',')];
  for (const r of rows) {
    csvLines.push(header.map((h) => JSON.stringify(r[h] ?? '')).join(','));
  }
  const csv = csvLines.join('\n');
  res.writeHead(200, {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename="${type}-report.csv"`,
  });
  res.end(csv);
});

// ---------- Server ----------
const server = http.createServer(async (req, res) => {
  const parsedUrl = new URL(req.url, `http://${req.headers.host}`);
  const pathname = parsedUrl.pathname;
  const query = Object.fromEntries(parsedUrl.searchParams.entries());

  if (pathname.startsWith('/api/')) {
    const match = matchRoute(req.method, pathname);
    if (!match) return sendJson(res, 404, { error: 'Not found' });
    try {
      await match.handler(req, res, match.params, query);
    } catch (err) {
      console.error(err);
      sendJson(res, 500, { error: err.message || 'Server error' });
    }
    return;
  }

  serveStatic(req, res, pathname);
});

server.listen(PORT, () => {
  console.log(`Gym Fees Management System running at http://localhost:${PORT}`);
  console.log(`Default login -> admin / admin123  (Administrator)`);
  console.log(`Default login -> frontdesk / desk123 (Front Desk Staff)`);
});
