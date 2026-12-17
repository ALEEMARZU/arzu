// db.js
// Sets up the SQLite database (using Node's built-in node:sqlite module,
// so there is nothing to npm install) and seeds it with default data
// the first time the app runs.

const path = require('path');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');

const DB_PATH = path.join(__dirname, 'data', 'gym.db');

const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA foreign_keys = ON;');

function hashPassword(plain, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(plain, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(plain, stored) {
  const [salt, hash] = stored.split(':');
  const check = crypto.scryptSync(plain, salt, 64).toString('hex');
  return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(check, 'hex'));
}

function init() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      user_id     INTEGER PRIMARY KEY AUTOINCREMENT,
      username    TEXT UNIQUE NOT NULL,
      password    TEXT NOT NULL,
      full_name   TEXT NOT NULL,
      role        TEXT NOT NULL CHECK (role IN ('Admin','FrontDeskStaff')),
      email       TEXT UNIQUE,
      created_at  TEXT DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS membership_plan (
      plan_id          INTEGER PRIMARY KEY AUTOINCREMENT,
      plan_name        TEXT UNIQUE NOT NULL,
      duration_months  INTEGER NOT NULL,
      fee_amount       DECIMAL(10,2) NOT NULL,
      description      TEXT
    );

    CREATE TABLE IF NOT EXISTS member (
      member_id       INTEGER PRIMARY KEY AUTOINCREMENT,
      name            TEXT NOT NULL,
      age             INTEGER NOT NULL,
      gender          TEXT NOT NULL CHECK (gender IN ('Male','Female','Other')),
      contact_number  TEXT NOT NULL,
      address         TEXT NOT NULL,
      plan_id         INTEGER REFERENCES membership_plan(plan_id),
      joining_date    TEXT NOT NULL,
      status          TEXT NOT NULL DEFAULT 'Active' CHECK (status IN ('Active','Inactive'))
    );

    CREATE TABLE IF NOT EXISTS payment (
      payment_id      INTEGER PRIMARY KEY AUTOINCREMENT,
      member_id       INTEGER NOT NULL REFERENCES member(member_id),
      amount_paid     DECIMAL(10,2) NOT NULL,
      payment_date    TEXT NOT NULL,
      payment_mode    TEXT NOT NULL CHECK (payment_mode IN ('Cash','Card','UPI','Online')),
      billing_period  TEXT NOT NULL,
      due_amount      DECIMAL(10,2) DEFAULT 0.00,
      received_by     INTEGER REFERENCES users(user_id),
      recorded_at     TEXT DEFAULT CURRENT_TIMESTAMP
    );
  `);

  // Seed default users on first run
  const userCount = db.prepare('SELECT COUNT(*) AS c FROM users').get().c;
  if (userCount === 0) {
    const insertUser = db.prepare(
      `INSERT INTO users (username, password, full_name, role, email) VALUES (?, ?, ?, ?, ?)`
    );
    insertUser.run('admin', hashPassword('admin123'), 'System Administrator', 'Admin', 'admin@gym.local');
    insertUser.run('frontdesk', hashPassword('desk123'), 'Front Desk Staff', 'FrontDeskStaff', 'frontdesk@gym.local');
  }

  // Seed default membership plans on first run
  const planCount = db.prepare('SELECT COUNT(*) AS c FROM membership_plan').get().c;
  if (planCount === 0) {
    const insertPlan = db.prepare(
      `INSERT INTO membership_plan (plan_name, duration_months, fee_amount, description) VALUES (?, ?, ?, ?)`
    );
    insertPlan.run('Monthly', 1, 1500.00, 'Pay-as-you-go, billed every month');
    insertPlan.run('Quarterly', 3, 4000.00, 'Billed every 3 months, small discount vs monthly');
    insertPlan.run('Annual', 12, 14000.00, 'Billed once a year, best value');
  }
}

module.exports = { db, init, hashPassword, verifyPassword };
