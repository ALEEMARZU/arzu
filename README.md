# Iron Ledger — Gym Fees Management System (GFMS)

A full working implementation of the SRS: Login, Add Member, Member Details, Fee Payment, and Report modules, backed by a relational SQLite database matching the schema in Section 4.3 of the SRS.

## Tech stack

- **Frontend:** Plain HTML, CSS, and JavaScript (no framework, no build step)
- **Backend:** Node.js — built-in `http` module only, no Express
- **Database:** SQLite, via Node's built-in `node:sqlite` module

There is **nothing to `npm install`** — every piece is either a browser API or a Node.js core module. This keeps the project simple to run and grade, and avoids version/dependency issues.

## Requirements

- Node.js **22.5 or later** (needed for the built-in `node:sqlite` module). Check your version with `node -v`.

## How to run

```bash
cd gym-fees-app
node server.js
```

Then open **http://localhost:3000** in your browser.

You'll see a small experimental-feature warning about SQLite printed in the terminal — that's expected and harmless; it just means Node's built-in SQLite support is newer than most Node features.

## Default logins

| Role              | Username    | Password  |
|-------------------|-------------|-----------|
| Administrator     | `admin`     | `admin123`|
| Front Desk Staff  | `frontdesk` | `desk123` |

Passwords are stored salted and hashed (scrypt), not in plain text.

## What's implemented

**Module 1 — Login**
- Username/password authentication with hashed passwords (FR-1)
- Error messages for bad credentials, account lockout after 5 failed attempts (FR-2)
- Role-based access: only Admins can deactivate members (FR-3)
- Logout clears the session (FR-4)

**Module 2 — Add Member**
- Registration form capturing name, age, gender, contact, address, plan, joining date (FR-5)
- Auto-incrementing Member ID (FR-6)
- Server-side validation of required fields and phone number format (FR-7)
- Membership plan dropdown sourced from the `membership_plan` table (FR-8)

**Module 3 — Member Details**
- Member list with ID, name, plan, status, and live due amount (FR-9)
- Live search by ID, name, or contact number (FR-10)
- Edit modal to update any member field (FR-11)
- Deactivate (soft-delete) restricted to Admins, preserving payment history (FR-12)

**Module 4 — Fee Payment**
- Record a payment: amount, date, mode, billing period (FR-13)
- Automatic due-amount calculation per billing period, based on the member's plan fee (FR-14)
- Printable receipt after every payment, and from payment history (FR-15)
- Full payment history per member (FR-16)

**Module 5 — Report**
- Fee collection report for a date range, with totals (FR-17)
- Pending/overdue dues report (FR-18)
- Active members report, filterable by plan (FR-19)
- CSV export for all three reports, plus browser print via `window.print()` (FR-20)

## Notes on the due-amount model

Each payment is recorded against a `billing_period` (e.g. "Sep 2026"). The due amount for that period is:

```
due = plan fee − (sum of all payments made for that member + period)
```

This is stored on the payment row (matching the `due_amount` column in the SRS schema) and is also what drives the Pending Dues report and the dashboard.

## Project structure

```
gym-fees-app/
├── server.js          Backend: routing, sessions, REST API
├── db.js               SQLite schema + seed data
├── package.json
├── data/                gym.db is created here on first run
└── public/
    ├── index.html       Login screen
    ├── app.html          Main app shell (Dashboard, all 5 modules)
    ├── css/style.css
    └── js/
        ├── login.js
        └── app.js
```

## Extending it

- Swap `node:sqlite` for MySQL/PostgreSQL by replacing `db.js` — the SQL is close to standard and the rest of the app is unaffected.
- The frontend calls a plain JSON REST API (`/api/...`), so it can be dropped in favor of React/Vue later without touching the backend.
