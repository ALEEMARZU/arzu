// ---------- State ----------
let CURRENT_USER = null;
let PLANS = [];

// ---------- Small helpers ----------
function $(sel) { return document.querySelector(sel); }
function $all(sel) { return Array.from(document.querySelectorAll(sel)); }
function fmtMoney(n) { return '₹' + Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function todayISO() { return new Date().toISOString().slice(0, 10); }

function toast(message, isError = false) {
  const root = document.getElementById('toast-root');
  const el = document.createElement('div');
  el.className = 'toast' + (isError ? ' error' : '');
  el.textContent = message;
  root.appendChild(el);
  setTimeout(() => el.remove(), 3200);
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  let data = null;
  try { data = await res.json(); } catch (e) { /* no body */ }
  if (!res.ok) {
    const msg = (data && data.error) || `Request failed (${res.status})`;
    throw new Error(msg);
  }
  return data;
}

// ---------- Auth guard + shell setup ----------
async function boot() {
  let session;
  try {
    session = await api('/api/session');
  } catch (e) {
    return window.location.href = '/index.html';
  }
  if (!session.authenticated) return window.location.href = '/index.html';
  CURRENT_USER = session;
  document.getElementById('user-name').textContent = session.full_name;
  document.getElementById('user-role').textContent = session.role === 'Admin' ? 'Administrator' : 'Front Desk Staff';

  // Only Admin sees the delete/deactivate ability — handled per-row later.

  PLANS = await api('/api/plans');
  populatePlanSelects();

  wireNav();
  wireLogout();
  wireAddMember();
  wireMembers();
  wireEditModal();
  wirePayments();
  wireReports();
  wireReceiptModal();

  document.getElementById('am-joining').value = todayISO();
  document.getElementById('pay-date').value = todayISO();

  await loadDashboard();
}

function wireLogout() {
  document.getElementById('logout-btn').addEventListener('click', async () => {
    await api('/api/logout', { method: 'POST' });
    window.location.href = '/index.html';
  });
}

function wireNav() {
  $all('.nav-item').forEach((item) => {
    item.addEventListener('click', () => switchSection(item.dataset.section));
  });
}

async function switchSection(name) {
  $all('.nav-item').forEach((i) => i.classList.toggle('active', i.dataset.section === name));
  $all('.section').forEach((s) => s.classList.remove('active'));
  document.getElementById('section-' + name).classList.add('active');

  if (name === 'dashboard') await loadDashboard();
  if (name === 'members') await loadMembers();
  if (name === 'payments') await refreshPaymentMemberSelects();
}

function populatePlanSelects() {
  const opts = PLANS.map((p) => `<option value="${p.plan_id}">${escapeHtml(p.plan_name)} — ${fmtMoney(p.fee_amount)}</option>`).join('');
  ['am-plan', 'em-plan'].forEach((id) => { document.getElementById(id).innerHTML = opts; });

  const planFilter = document.getElementById('rep-active-plan');
  planFilter.innerHTML = '<option value="">All plans</option>' +
    PLANS.map((p) => `<option value="${p.plan_id}">${escapeHtml(p.plan_name)}</option>`).join('');
}

// ================= DASHBOARD =================
async function loadDashboard() {
  const [members, pending, collection] = await Promise.all([
    api('/api/members'),
    api('/api/reports/pending'),
    api(`/api/reports/collection?from=${monthStart()}&to=${todayISO()}`),
  ]);
  const active = members.filter((m) => m.status === 'Active');
  const totalDue = pending.reduce((s, m) => s + Number(m.due_amount), 0);

  const stats = document.getElementById('dash-stats');
  stats.innerHTML = `
    <div class="stat"><div class="num">${active.length}</div><div class="label">Active members</div></div>
    <div class="stat"><div class="num">${pending.length}</div><div class="label">Members with dues</div></div>
    <div class="stat"><div class="num">${fmtMoney(collection.total)}</div><div class="label">Collected this month</div></div>
    <div class="stat"><div class="num">${fmtMoney(totalDue)}</div><div class="label">Total dues outstanding</div></div>
  `;

  const body = document.getElementById('dash-pending-table').querySelector('tbody');
  const empty = document.getElementById('dash-pending-empty');
  if (pending.length === 0) {
    body.innerHTML = '';
    empty.style.display = 'block';
  } else {
    empty.style.display = 'none';
    body.innerHTML = pending.slice(0, 8).map((m) => `
      <tr>
        <td>${escapeHtml(m.name)} <span class="helper-text">#${m.member_id}</span></td>
        <td>${escapeHtml(m.plan_name || '—')}</td>
        <td>${escapeHtml(m.contact_number)}</td>
        <td><span class="badge badge-due">${fmtMoney(m.due_amount)}</span></td>
      </tr>
    `).join('');
  }
}

function monthStart() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-01`;
}

// ================= ADD MEMBER (FR-5..FR-8) =================
function wireAddMember() {
  const form = document.getElementById('add-member-form');
  const errorBox = document.getElementById('am-error');
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    errorBox.style.display = 'none';

    const payload = {
      name: document.getElementById('am-name').value.trim(),
      age: Number(document.getElementById('am-age').value),
      gender: document.getElementById('am-gender').value,
      contact_number: document.getElementById('am-contact').value.trim(),
      address: document.getElementById('am-address').value.trim(),
      plan_id: Number(document.getElementById('am-plan').value),
      joining_date: document.getElementById('am-joining').value,
    };

    if (!payload.name || !payload.age || !payload.gender || !payload.contact_number || !payload.address || !payload.plan_id || !payload.joining_date) {
      errorBox.textContent = 'Please fill in every field before saving.';
      errorBox.style.display = 'block';
      return;
    }

    try {
      const member = await api('/api/members', { method: 'POST', body: JSON.stringify(payload) });
      toast(`Member #${member.member_id} — ${member.name} registered.`);
      form.reset();
      document.getElementById('am-joining').value = todayISO();
      await refreshPaymentMemberSelects();
    } catch (err) {
      errorBox.textContent = err.message;
      errorBox.style.display = 'block';
    }
  });
}

// ================= MEMBER DETAILS (FR-9..FR-12) =================
function wireMembers() {
  const search = document.getElementById('member-search');
  let debounce;
  search.addEventListener('input', () => {
    clearTimeout(debounce);
    debounce = setTimeout(loadMembers, 250);
  });
  document.getElementById('member-search-clear').addEventListener('click', () => {
    search.value = '';
    loadMembers();
  });
}

async function loadMembers() {
  const q = document.getElementById('member-search').value.trim();
  const members = await api('/api/members' + (q ? `?search=${encodeURIComponent(q)}` : ''));
  const body = document.getElementById('members-table-body');
  const empty = document.getElementById('members-empty');

  if (members.length === 0) {
    body.innerHTML = '';
    empty.style.display = 'block';
    return;
  }
  empty.style.display = 'none';

  body.innerHTML = members.map((m) => `
    <tr>
      <td>#${m.member_id}</td>
      <td>${escapeHtml(m.name)}</td>
      <td>${escapeHtml(m.plan_name || '—')}</td>
      <td>${escapeHtml(m.contact_number)}</td>
      <td><span class="badge ${m.status === 'Active' ? 'badge-active' : 'badge-inactive'}">${m.status}</span></td>
      <td>${m.due_amount > 0 ? `<span class="badge badge-due">${fmtMoney(m.due_amount)}</span>` : `<span class="badge badge-clear">Clear</span>`}</td>
      <td>
        <button class="link-btn" data-edit="${m.member_id}">Edit</button>
        ${CURRENT_USER.role === 'Admin' && m.status === 'Active' ? `<button class="link-btn" data-deactivate="${m.member_id}" style="color:var(--plate-red);">Deactivate</button>` : ''}
      </td>
    </tr>
  `).join('');

  $all('[data-edit]').forEach((btn) => btn.addEventListener('click', () => openEditModal(btn.dataset.edit)));
  $all('[data-deactivate]').forEach((btn) => btn.addEventListener('click', () => deactivateMember(btn.dataset.deactivate)));
}

async function deactivateMember(id) {
  if (!confirm('Deactivate this member? They will be removed from the active member list.')) return;
  try {
    await api(`/api/members/${id}`, { method: 'DELETE' });
    toast('Member deactivated.');
    loadMembers();
  } catch (err) {
    toast(err.message, true);
  }
}

function wireEditModal() {
  document.getElementById('em-cancel').addEventListener('click', closeEditModal);
  document.getElementById('edit-modal').addEventListener('click', (e) => {
    if (e.target.id === 'edit-modal') closeEditModal();
  });
  document.getElementById('edit-member-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = document.getElementById('em-id').value;
    const errorBox = document.getElementById('em-error');
    errorBox.style.display = 'none';
    const payload = {
      name: document.getElementById('em-name').value.trim(),
      age: Number(document.getElementById('em-age').value),
      gender: document.getElementById('em-gender').value,
      contact_number: document.getElementById('em-contact').value.trim(),
      address: document.getElementById('em-address').value.trim(),
      plan_id: Number(document.getElementById('em-plan').value),
      status: document.getElementById('em-status').value,
    };
    try {
      await api(`/api/members/${id}`, { method: 'PUT', body: JSON.stringify(payload) });
      toast('Member details updated.');
      closeEditModal();
      loadMembers();
    } catch (err) {
      errorBox.textContent = err.message;
      errorBox.style.display = 'block';
    }
  });
}

async function openEditModal(id) {
  const m = await api(`/api/members/${id}`);
  document.getElementById('em-id').value = m.member_id;
  document.getElementById('em-name').value = m.name;
  document.getElementById('em-age').value = m.age;
  document.getElementById('em-gender').value = m.gender;
  document.getElementById('em-contact').value = m.contact_number;
  document.getElementById('em-address').value = m.address;
  document.getElementById('em-plan').value = m.plan_id;
  document.getElementById('em-status').value = m.status;
  document.getElementById('em-error').style.display = 'none';
  document.getElementById('edit-modal').classList.add('active');
}
function closeEditModal() { document.getElementById('edit-modal').classList.remove('active'); }

// ================= FEE PAYMENT (FR-13..FR-16) =================
async function refreshPaymentMemberSelects() {
  const members = await api('/api/members');
  const active = members.filter((m) => m.status === 'Active');
  const opts = active.map((m) => `<option value="${m.member_id}" data-due="${m.due_amount}" data-plan="${escapeHtml(m.plan_name || '')}">
    #${m.member_id} — ${escapeHtml(m.name)}
  </option>`).join('');

  const paySel = document.getElementById('pay-member');
  const histSel = document.getElementById('hist-member');
  paySel.innerHTML = '<option value="">Select a member…</option>' + opts;
  histSel.innerHTML = '<option value="">Select a member…</option>' + opts;
}

function wirePayments() {
  const paySel = document.getElementById('pay-member');
  paySel.addEventListener('change', () => {
    const opt = paySel.selectedOptions[0];
    const info = document.getElementById('pay-member-info');
    if (!opt || !opt.value) { info.textContent = ''; return; }
    const due = Number(opt.dataset.due);
    info.textContent = `${opt.dataset.plan} plan — currently ${due > 0 ? `owes ${fmtMoney(due)}` : 'no dues'}.`;
  });

  document.getElementById('payment-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errorBox = document.getElementById('pay-error');
    errorBox.style.display = 'none';
    const payload = {
      member_id: Number(document.getElementById('pay-member').value),
      amount_paid: Number(document.getElementById('pay-amount').value),
      payment_date: document.getElementById('pay-date').value,
      payment_mode: document.getElementById('pay-mode').value,
      billing_period: document.getElementById('pay-period').value.trim(),
    };
    if (!payload.member_id || !payload.amount_paid || !payload.payment_date || !payload.billing_period) {
      errorBox.textContent = 'Please fill in every field before saving.';
      errorBox.style.display = 'block';
      return;
    }
    try {
      const payment = await api('/api/payments', { method: 'POST', body: JSON.stringify(payload) });
      toast('Payment recorded.');
      document.getElementById('payment-form').reset();
      document.getElementById('pay-date').value = todayISO();
      await refreshPaymentMemberSelects();
      showReceipt(payment.payment_id);
    } catch (err) {
      errorBox.textContent = err.message;
      errorBox.style.display = 'block';
    }
  });

  document.getElementById('hist-member').addEventListener('change', loadHistory);
}

async function loadHistory() {
  const id = document.getElementById('hist-member').value;
  const body = document.getElementById('history-table-body');
  const empty = document.getElementById('history-empty');
  if (!id) { body.innerHTML = ''; empty.style.display = 'none'; return; }

  const rows = await api(`/api/members/${id}/payments`);
  if (rows.length === 0) {
    body.innerHTML = '';
    empty.style.display = 'block';
    return;
  }
  empty.style.display = 'none';
  body.innerHTML = rows.map((p) => `
    <tr>
      <td>${p.payment_date}</td>
      <td>${escapeHtml(p.billing_period)}</td>
      <td>${fmtMoney(p.amount_paid)}</td>
      <td>${p.payment_mode}</td>
      <td>${p.due_amount > 0 ? `<span class="badge badge-due">${fmtMoney(p.due_amount)}</span>` : `<span class="badge badge-clear">Clear</span>`}</td>
      <td>${escapeHtml(p.received_by_name || '—')}</td>
      <td><button class="link-btn" data-receipt="${p.payment_id}">Receipt</button></td>
    </tr>
  `).join('');
  $all('[data-receipt]').forEach((btn) => btn.addEventListener('click', () => showReceipt(btn.dataset.receipt)));
}

// ---------- Receipt (FR-15) ----------
function wireReceiptModal() {
  document.getElementById('receipt-close').addEventListener('click', () => {
    document.getElementById('receipt-modal').classList.remove('active');
  });
  document.getElementById('receipt-modal').addEventListener('click', (e) => {
    if (e.target.id === 'receipt-modal') document.getElementById('receipt-modal').classList.remove('active');
  });
  document.getElementById('receipt-print').addEventListener('click', () => window.print());
}

async function showReceipt(paymentId) {
  const { payment, member } = await api(`/api/payments/${paymentId}/receipt`);
  const html = `
    <div class="receipt-print">
      <div class="display" style="font-size:1.8rem;">IRON LEDGER — Receipt</div>
      <p class="helper-text">Receipt #${payment.payment_id} &middot; ${payment.payment_date}</p>
      <hr style="border-color:var(--line); margin:1em 0;">
      <p><strong>Member:</strong> ${escapeHtml(member.name)} (#${member.member_id})</p>
      <p><strong>Contact:</strong> ${escapeHtml(member.contact_number)}</p>
      <p><strong>Billing period:</strong> ${escapeHtml(payment.billing_period)}</p>
      <p><strong>Amount paid:</strong> ${fmtMoney(payment.amount_paid)}</p>
      <p><strong>Payment mode:</strong> ${payment.payment_mode}</p>
      <p><strong>Remaining due:</strong> ${fmtMoney(payment.due_amount)}</p>
      <p><strong>Received by:</strong> ${escapeHtml(payment.received_by_name || '—')}</p>
    </div>
  `;
  document.getElementById('receipt-content').innerHTML = html;
  document.getElementById('receipt-modal').classList.add('active');
}

// ================= REPORTS (FR-17..FR-20) =================
function wireReports() {
  document.getElementById('rep-collection-run').addEventListener('click', runCollectionReport);
  document.getElementById('rep-collection-export').addEventListener('click', () => {
    const from = document.getElementById('rep-from').value;
    const to = document.getElementById('rep-to').value;
    window.open(`/api/reports/export?type=collection&from=${from}&to=${to}`, '_blank');
  });

  document.getElementById('rep-pending-run').addEventListener('click', runPendingReport);
  document.getElementById('rep-pending-export').addEventListener('click', () => {
    window.open('/api/reports/export?type=pending', '_blank');
  });

  document.getElementById('rep-active-run').addEventListener('click', runActiveReport);
  document.getElementById('rep-active-export').addEventListener('click', () => {
    window.open('/api/reports/export?type=active', '_blank');
  });

  // Default the collection report to this month
  document.getElementById('rep-from').value = monthStart();
  document.getElementById('rep-to').value = todayISO();
}

async function runCollectionReport() {
  const from = document.getElementById('rep-from').value || '0000-01-01';
  const to = document.getElementById('rep-to').value || '9999-12-31';
  const data = await api(`/api/reports/collection?from=${from}&to=${to}`);
  document.getElementById('rep-collection-summary').textContent =
    `${data.count} payment(s) totalling ${fmtMoney(data.total)} between ${from} and ${to}.`;
  document.getElementById('rep-collection-body').innerHTML = data.rows.map((r) => `
    <tr><td>${r.payment_date}</td><td>${escapeHtml(r.member_name)}</td><td>${escapeHtml(r.billing_period)}</td><td>${r.payment_mode}</td><td>${fmtMoney(r.amount_paid)}</td></tr>
  `).join('') || `<tr><td colspan="5" class="helper-text">No payments in this range.</td></tr>`;
}

async function runPendingReport() {
  const rows = await api('/api/reports/pending');
  document.getElementById('rep-pending-body').innerHTML = rows.map((m) => `
    <tr><td>${escapeHtml(m.name)} <span class="helper-text">#${m.member_id}</span></td><td>${escapeHtml(m.plan_name || '—')}</td><td>${escapeHtml(m.contact_number)}</td><td><span class="badge badge-due">${fmtMoney(m.due_amount)}</span></td></tr>
  `).join('') || `<tr><td colspan="4" class="helper-text">No pending dues right now.</td></tr>`;
}

async function runActiveReport() {
  const planId = document.getElementById('rep-active-plan').value;
  const rows = await api('/api/reports/active' + (planId ? `?plan_id=${planId}` : ''));
  document.getElementById('rep-active-body').innerHTML = rows.map((m) => `
    <tr><td>#${m.member_id}</td><td>${escapeHtml(m.name)}</td><td>${escapeHtml(m.plan_name || '—')}</td><td>${m.joining_date}</td><td>${m.due_amount > 0 ? fmtMoney(m.due_amount) : '—'}</td></tr>
  `).join('') || `<tr><td colspan="5" class="helper-text">No active members for this filter.</td></tr>`;
}

boot();
