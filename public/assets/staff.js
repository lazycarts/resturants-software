(function () {
  const { api, escapeHtml, formatPrice, formatDuration, showToast } = QRApp;

  const state = {
    settings: { restaurantName: 'Restaurant', currency: 'Rs.', slaMinutes: 30 },
    branches: [],
    branchId: null, // null = all branches
    orders: [],
    recentServed: [],
    waiterCalls: [],
    activeTab: 'all', // all | kitchen | waiters
    soundEnabled: false,
    audioCtx: null,
    eventSource: null
  };

  function getSlaMs() {
    return (Number(state.settings.slaMinutes) || 30) * 60 * 1000;
  }

  function isOrderOverdue(order, now = Date.now()) {
    if (order.status === 'Served') return false;
    return now - order.createdAt >= getSlaMs();
  }

  function playBeep() {
    if (!state.audioCtx) return;
    try {
      if (state.audioCtx.state === 'suspended') {
        state.audioCtx.resume();
      }
      const ctx = state.audioCtx;
      const now = ctx.currentTime;
      [0, 0.22].forEach((offset, idx) => {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(idx === 0 ? 880 : 1046.5, now + offset);
        gain.gain.setValueAtTime(0.001, now + offset);
        gain.gain.exponentialRampToValueAtTime(0.25, now + offset + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.001, now + offset + 0.16);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(now + offset);
        osc.stop(now + offset + 0.18);
      });
    } catch {
      // Ignore Web Audio errors if locked
    }
  }

  function enableSound() {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) {
      showToast('Browser does not support Web Audio', true);
      return;
    }
    if (!state.audioCtx) {
      state.audioCtx = new AudioContextClass();
    }
    state.audioCtx.resume().then(() => {
      state.soundEnabled = true;
      updateSoundButton();
      playBeep();
      showToast('Sound alerts enabled!');
    });
  }

  function updateSoundButton() {
    const btn = document.getElementById('sound-toggle-btn');
    if (state.soundEnabled) {
      btn.textContent = '🔊 Sound Enabled';
      btn.className = 'btn btn-success btn-sm';
    } else {
      btn.textContent = '🔇 Enable Sound';
      btn.className = 'btn btn-warning btn-sm';
    }
  }

  function branchNameFor(branchId) {
    const b = state.branches.find((x) => x.id === branchId);
    return b ? b.name : '';
  }

  // Group by branch AND table: both branches have a "Table 3", and the
  // All Branches view must never merge them into one group.
  function groupOrdersByTable(orders) {
    const groups = new Map();
    for (const order of orders) {
      const key = `${order.branchId}:${order.tableNumber}`;
      if (!groups.has(key)) {
        groups.set(key, {
          branchId: order.branchId,
          tableNumber: order.tableNumber,
          tableId: order.tableId,
          orders: []
        });
      }
      groups.get(key).orders.push(order);
    }
    return Array.from(groups.values()).sort((a, b) => {
      const aEarliest = Math.min(...a.orders.map((o) => o.createdAt));
      const bEarliest = Math.min(...b.orders.map((o) => o.createdAt));
      return aEarliest - bEarliest;
    });
  }

  function renderOrderCard(order, now) {
    const overdue = isOrderOverdue(order, now);
    const needsBeepAck = overdue && !order.beepAcknowledgedAt;
    const elapsed = formatDuration((order.servedAt || now) - order.createdAt);

    let actionBtn = '';
    if (order.status === 'New') {
      actionBtn = `<button type="button" class="btn btn-primary btn-sm" data-advance-order="${order.id}" data-next-status="Preparing">Start Preparing</button>`;
    } else if (order.status === 'Preparing') {
      actionBtn = `<button type="button" class="btn btn-warning btn-sm" data-advance-order="${order.id}" data-next-status="Ready">Mark Ready</button>`;
    } else if (order.status === 'Ready') {
      actionBtn = `<button type="button" class="btn btn-success btn-sm" data-advance-order="${order.id}" data-next-status="Served">Mark Served</button>`;
    }

    return `
      <div class="order-card ${overdue ? 'is-overdue' : ''}" data-staff-order="${order.id}">
        <div style="display: flex; justify-content: space-between; align-items: center; gap: 6px;">
          <div>
            <strong>${escapeHtml(order.orderNumber)}</strong>
            <span class="badge badge-${order.status.toLowerCase()}" style="margin-left: 4px;">${escapeHtml(order.status)}</span>
            ${overdue ? `<span class="badge badge-danger" style="margin-left: 4px;">LATE &gt; ${state.settings.slaMinutes}m</span>` : ''}
          </div>
          <span class="timer-chip" data-staff-timer="${order.id}">${elapsed}</span>
        </div>

        <div style="font-size: 0.92rem;">
          ${order.items
            .map(
              (it) =>
                `<div style="display: flex; justify-content: space-between;">
                  <span><strong>${it.quantity}×</strong> ${escapeHtml(it.name)}</span>
                  <span style="color: var(--muted);">${formatPrice(it.price * it.quantity, state.settings.currency)}</span>
                </div>`
            )
            .join('')}
        </div>

        ${order.notes ? `<div style="font-size: 0.82rem; background: var(--surface-alt); padding: 6px 8px; border-radius: 8px;">Note: ${escapeHtml(order.notes)}</div>` : ''}

        <div style="display: flex; gap: 8px; flex-wrap: wrap; margin-top: auto;">
          ${actionBtn}
          ${
            needsBeepAck
              ? `<button type="button" class="btn btn-danger btn-sm" data-ack-beep="${order.id}">🔕 Acknowledge Beep</button>`
              : overdue
                ? `<span style="font-size: 0.78rem; color: var(--danger); font-weight: 700; align-self: center;">Beep Acknowledged (Serve to clear red)</span>`
                : ''
          }
        </div>
      </div>`;
  }

  function renderWaiterCallsPanel(calls, now) {
    if (calls.length === 0) {
      return `
        <div class="card">
          <h3 style="margin: 0 0 8px;">🔔 Waiter Calls</h3>
          <div style="color: var(--muted); font-size: 0.9rem;">Koi pending waiter call nahi hai.</div>
        </div>`;
    }
    return `
      <div class="card">
        <h3 style="margin: 0 0 12px;">🔔 Waiter Calls (${calls.length})</h3>
        ${calls
          .map(
            (call) => `
          <div class="waiter-call-card">
            <div>
              <div style="font-weight: 800; font-size: 1rem;">Table ${call.tableNumber}${call.branchId ? ` · ${escapeHtml(branchNameFor(call.branchId))}` : ''} ko waiter chahiye</div>
              <div style="font-size: 0.82rem; color: #92400e;">Waiting: <span data-call-timer="${call.id}">${formatDuration(now - call.createdAt)}</span></div>
            </div>
            <button type="button" class="btn btn-primary btn-sm" data-handle-call="${call.id}">Handled</button>
          </div>`
          )
          .join('')}
      </div>`;
  }

  function branchName() {
    if (!state.branchId) return 'All Branches';
    const b = state.branches.find((x) => x.id === state.branchId);
    return b ? b.name : 'All Branches';
  }

  function renderBranchSelect() {
    const sel = document.getElementById('staff-branch-select');
    sel.innerHTML =
      '<option value="">All Branches</option>' +
      state.branches.map((b) => `<option value="${b.id}">${escapeHtml(b.name)}</option>`).join('');
    sel.value = state.branchId ? String(state.branchId) : '';
  }

  function render() {
    const now = Date.now();
    document.getElementById('staff-restaurant-name').textContent = `${state.settings.restaurantName} — Staff · ${branchName()}`;
    document.getElementById('sla-label').textContent = state.settings.slaMinutes;

    const overdueOrders = state.orders.filter((o) => isOrderOverdue(o, now));
    const unackedOrders = overdueOrders.filter((o) => !o.beepAcknowledgedAt);
    const overdueBanner = document.getElementById('overdue-banner');
    if (overdueOrders.length > 0) {
      overdueBanner.style.display = 'block';
      overdueBanner.innerHTML = `⚠️ ${overdueOrders.length} order(s) ${state.settings.slaMinutes}+ minutes se pending hain! ${
        unackedOrders.length > 0 && !state.soundEnabled
          ? '<span>(Sound sunne ke liye upar "Enable Sound" dabayein)</span>'
          : ''
      }`;
    } else {
      overdueBanner.style.display = 'none';
    }

    const newCount = state.orders.filter((o) => o.status === 'New').length;
    const prepCount = state.orders.filter((o) => o.status === 'Preparing').length;
    const readyCount = state.orders.filter((o) => o.status === 'Ready').length;
    document.getElementById('staff-summary-counts').textContent =
      `New: ${newCount} · Preparing: ${prepCount} · Ready: ${readyCount} · Waiter Calls: ${state.waiterCalls.length}`;

    const pendingCallByTable = new Map(
      state.waiterCalls.map((c) => [`${c.branchId}:${c.tableNumber}`, c])
    );
    let visibleOrders = state.orders;
    if (state.activeTab === 'kitchen') {
      visibleOrders = state.orders.filter((o) => o.status === 'New' || o.status === 'Preparing' || o.status === 'Ready');
    } else if (state.activeTab === 'waiters') {
      visibleOrders = state.orders.filter((o) => o.status === 'Ready' || o.status === 'Preparing' || o.status === 'New');
    }

    const groups = groupOrdersByTable(visibleOrders);
    const ordersHtml =
      groups.length === 0
        ? `<div class="card"><div style="color: var(--muted);">Abhi koi active order nahi hai.</div></div>`
        : groups
            .map((g) => {
              const tableCall = pendingCallByTable.get(`${g.branchId}:${g.tableNumber}`);
              return `
              <div class="table-group">
                <div class="table-group-header">
                  <div style="display: flex; align-items: center; gap: 10px;">
                    <strong style="font-size: 1.15rem;">Table ${g.tableNumber}</strong>
                    ${g.branchId ? `<span class="badge" style="background: var(--primary-soft); color: var(--primary);">${escapeHtml(branchNameFor(g.branchId))}</span>` : ''}
                    <span style="font-size: 0.85rem; color: var(--muted);">${g.orders.length} active order${g.orders.length > 1 ? 's' : ''}</span>
                  </div>
                  ${tableCall ? `<span class="badge badge-danger">🔔 Waiter Chahiye</span>` : ''}
                </div>
                <div class="order-cards-grid">
                  ${g.orders.map((o) => renderOrderCard(o, now)).join('')}
                </div>
              </div>`;
            })
            .join('');

    const content = document.getElementById('staff-content');
    if (state.activeTab === 'kitchen') {
      content.innerHTML = ordersHtml;
    } else {
      content.innerHTML = `
        <div class="staff-grid">
          <div>${renderWaiterCallsPanel(state.waiterCalls, now)}</div>
          <div>${ordersHtml}</div>
        </div>`;
    }

    document.getElementById('served-count').textContent = state.recentServed.length;
    document.getElementById('recent-served-list').innerHTML =
      state.recentServed.length === 0
        ? '<div style="color: var(--muted); font-size: 0.9rem;">No served orders yet.</div>'
        : state.recentServed
            .map((o) => {
              const dur = formatDuration((o.servedAt || o.createdAt) - o.createdAt);
              const wasLate = (o.servedAt || o.createdAt) - o.createdAt >= getSlaMs();
              return `
              <div style="display: flex; justify-content: space-between; align-items: center; padding: 8px 0; border-bottom: 1px solid var(--border); font-size: 0.9rem;">
                <div>
                  <strong>${escapeHtml(o.orderNumber)}</strong> · Table ${o.tableNumber}${o.branchId ? ` · ${escapeHtml(branchNameFor(o.branchId))}` : ''} · ${o.items.map((i) => `${i.quantity}× ${escapeHtml(i.name)}`).join(', ')}
                </div>
                <div style="display: flex; align-items: center; gap: 8px;">
                  ${wasLate ? '<span class="badge badge-danger">Late</span>' : ''}
                  <span class="timer-chip">${dur}</span>
                  ${o.review ? `<span>${'★'.repeat(o.review.rating)}</span>` : ''}
                </div>
              </div>`;
            })
            .join('');
  }

  function upsertActiveOrder(order) {
    if (order.status === 'Served') {
      state.orders = state.orders.filter((o) => o.id !== order.id);
      const idx = state.recentServed.findIndex((o) => o.id === order.id);
      if (idx === -1) state.recentServed.unshift(order);
      else state.recentServed[idx] = order;
      state.recentServed = state.recentServed.slice(0, 15);
    } else {
      const idx = state.orders.findIndex((o) => o.id === order.id);
      if (idx === -1) state.orders.push(order);
      else state.orders[idx] = order;
    }
    render();
  }

  function connectSSE() {
    if (state.eventSource) state.eventSource.close();
    const q = state.branchId ? `?branch=${state.branchId}` : '';
    const es = new EventSource(`/api/events/staff${q}`);
    state.eventSource = es;
    const statusEl = document.getElementById('staff-live-status');

    es.onopen = () => {
      statusEl.textContent = '● Live';
      statusEl.style.color = 'var(--success)';
    };
    es.onerror = () => {
      statusEl.textContent = '○ Reconnecting';
      statusEl.style.color = 'var(--warning)';
    };

    es.addEventListener('order:created', (e) => {
      const { order } = JSON.parse(e.data);
      upsertActiveOrder(order);
      showToast(`New order ${order.orderNumber} — ${branchNameFor(order.branchId)} Table ${order.tableNumber}`);
    });

    es.addEventListener('order:updated', (e) => {
      const { order } = JSON.parse(e.data);
      upsertActiveOrder(order);
    });

    es.addEventListener('review:submitted', (e) => {
      const { order } = JSON.parse(e.data);
      upsertActiveOrder(order);
    });

    es.addEventListener('waiter:called', (e) => {
      const { call } = JSON.parse(e.data);
      if (!state.waiterCalls.some((c) => c.id === call.id)) {
        state.waiterCalls.push(call);
      }
      render();
      if (state.soundEnabled) playBeep();
      showToast(`🔔 ${branchNameFor(call.branchId)} Table ${call.tableNumber} ko waiter chahiye!`);
    });

    es.addEventListener('waiter:handled', (e) => {
      const { call } = JSON.parse(e.data);
      state.waiterCalls = state.waiterCalls.filter((c) => c.id !== call.id);
      render();
    });

    es.addEventListener('settings:updated', (e) => {
      const { settings } = JSON.parse(e.data);
      state.settings = settings;
      render();
    });
  }

  async function loadBootstrap() {
    const q = state.branchId ? `?branch=${state.branchId}` : '';
    const data = await api(`/api/staff/bootstrap${q}`);
    state.settings = data.settings;
    state.branches = data.branches || [];
    state.orders = data.orders;
    state.recentServed = data.recentServed || [];
    state.waiterCalls = data.waiterCalls;

    document.getElementById('staff-login-card').style.display = 'none';
    document.getElementById('staff-workspace').style.display = 'block';
    document.getElementById('staff-controls').style.display = 'flex';
    updateSoundButton();
    renderBranchSelect();
    render();
    connectSSE();
  }

  function bindEvents() {
    document.getElementById('staff-login-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const pin = document.getElementById('staff-pin-input').value;
      try {
        await api('/api/auth/login', {
          method: 'POST',
          body: JSON.stringify({ role: 'staff', pin })
        });
        document.getElementById('staff-pin-input').value = '';
        await loadBootstrap();
      } catch (err) {
        showToast(err.message, true);
      }
    });

    document.getElementById('staff-logout-btn').addEventListener('click', async () => {
      await api('/api/auth/logout', { method: 'POST' });
      if (state.eventSource) state.eventSource.close();
      document.getElementById('staff-workspace').style.display = 'none';
      document.getElementById('staff-controls').style.display = 'none';
      document.getElementById('staff-login-card').style.display = 'block';
    });

    document.getElementById('staff-branch-select').addEventListener('change', async (e) => {
      state.branchId = e.target.value ? Number(e.target.value) : null;
      try {
        localStorage.setItem('kfc_staff_branch', state.branchId ? String(state.branchId) : '');
      } catch {}
      if (state.eventSource) state.eventSource.close();
      try {
        await loadBootstrap();
      } catch (err) {
        showToast(err.message, true);
      }
    });

    document.getElementById('sound-toggle-btn').addEventListener('click', enableSound);
    document.getElementById('test-beep-btn').addEventListener('click', () => {
      if (!state.soundEnabled) enableSound();
      else playBeep();
    });

    document.addEventListener('click', async (e) => {
      const tabBtn = e.target.closest('[data-staff-tab]');
      if (tabBtn) {
        state.activeTab = tabBtn.dataset.staffTab;
        document.querySelectorAll('[data-staff-tab]').forEach((b) => {
          b.classList.toggle('active', b.dataset.staffTab === state.activeTab);
        });
        render();
        return;
      }

      const advBtn = e.target.closest('[data-advance-order]');
      if (advBtn) {
        const orderId = Number(advBtn.dataset.advanceOrder);
        const status = advBtn.dataset.nextStatus;
        advBtn.disabled = true;
        try {
          const res = await api(`/api/staff/orders/${orderId}/status`, {
            method: 'POST',
            body: JSON.stringify({ status })
          });
          upsertActiveOrder(res.order);
        } catch (err) {
          showToast(err.message, true);
          advBtn.disabled = false;
        }
        return;
      }

      const ackBtn = e.target.closest('[data-ack-beep]');
      if (ackBtn) {
        const orderId = Number(ackBtn.dataset.ackBeep);
        try {
          const res = await api(`/api/staff/orders/${orderId}/ack-beep`, { method: 'POST' });
          upsertActiveOrder(res.order);
          showToast('Beep acknowledged');
        } catch (err) {
          showToast(err.message, true);
        }
        return;
      }

      const callBtn = e.target.closest('[data-handle-call]');
      if (callBtn) {
        const callId = Number(callBtn.dataset.handleCall);
        callBtn.disabled = true;
        try {
          await api(`/api/staff/waiter-calls/${callId}/handle`, { method: 'POST' });
          state.waiterCalls = state.waiterCalls.filter((c) => c.id !== callId);
          render();
          showToast('Waiter call marked handled');
        } catch (err) {
          showToast(err.message, true);
          callBtn.disabled = false;
        }
      }
    });

    // Tick timers every second and re-render automatically when an order crosses the 30-min threshold
    setInterval(() => {
      const now = Date.now();
      let crossedThreshold = false;
      for (const order of state.orders) {
        const card = document.querySelector(`[data-staff-order="${order.id}"]`);
        const timerEl = document.querySelector(`[data-staff-timer="${order.id}"]`);
        if (timerEl) {
          timerEl.textContent = formatDuration(now - order.createdAt);
        }
        if (card && isOrderOverdue(order, now) && !card.classList.contains('is-overdue')) {
          crossedThreshold = true;
        }
      }
      for (const call of state.waiterCalls) {
        const el = document.querySelector(`[data-call-timer="${call.id}"]`);
        if (el) el.textContent = formatDuration(now - call.createdAt);
      }
      if (crossedThreshold) {
        render();
        if (state.soundEnabled) playBeep();
      }
    }, 1000);

    // Repeating alert beep every 4 seconds for any unacknowledged overdue order
    setInterval(() => {
      if (!state.soundEnabled) return;
      const now = Date.now();
      const hasUnackedOverdue = state.orders.some(
        (o) => isOrderOverdue(o, now) && !o.beepAcknowledgedAt
      );
      if (hasUnackedOverdue) {
        playBeep();
      }
    }, 4000);
  }

  async function init() {
    bindEvents();
    try {
      const saved = localStorage.getItem('kfc_staff_branch');
      state.branchId = saved ? Number(saved) : null;
    } catch {}
    try {
      const auth = await api('/api/auth/status');
      if (auth.isStaff) {
        await loadBootstrap();
      } else {
        document.getElementById('staff-login-card').style.display = 'block';
      }
    } catch {
      document.getElementById('staff-login-card').style.display = 'block';
    }
  }

  init();
})();
