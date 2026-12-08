(function () {
  const { api, escapeHtml, formatPrice, formatDuration, showToast } = QRApp;

  const state = {
    settings: null,
    baseUrl: '',
    lanUrls: [],
    tables: [],
    menuItems: [],
    completedOrders: [],
    itemSales: [],
    branches: [],
    branchFilter: 0, // 0 = all branches
    activeTab: 'menu'
  };

  function renderMenuTab() {
    const list = document.getElementById('owner-menu-list');
    if (state.menuItems.length === 0) {
      list.innerHTML = '<div class="card">No menu items yet.</div>';
      return;
    }

    list.innerHTML = state.menuItems
      .map(
        (item) => `
      <div class="card" style="margin-bottom: 10px; display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap;">
        <div>
          <span class="badge badge-new">${escapeHtml(item.category)}</span>
          <strong style="margin-left: 8px; font-size: 1.02rem;">${escapeHtml(item.name)}</strong>
          <span style="margin-left: 8px; font-weight: 800; color: var(--primary);">${formatPrice(item.price, state.settings.currency)}</span>
          ${item.description ? `<div style="font-size: 0.85rem; color: var(--muted); margin-top: 4px;">${escapeHtml(item.description)}</div>` : ''}
        </div>
        <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap;">
          <button type="button" class="btn btn-sm ${item.isAvailable ? 'btn-success' : 'btn-danger'}" data-toggle-avail="${item.id}" data-next-avail="${!item.isAvailable}">
            ${item.isAvailable ? 'Available' : 'Sold Out'}
          </button>
          <button type="button" class="btn btn-secondary btn-sm" data-edit-item="${item.id}">Edit</button>
          <button type="button" class="btn btn-secondary btn-sm" data-delete-item="${item.id}">Delete</button>
        </div>
      </div>`
      )
      .join('');
  }

  function tableCard(t) {
    return `
      <div class="qr-card" style="${t.active ? '' : 'opacity: 0.55;'}">
        <div style="font-size: 0.8rem; font-weight: 700; color: var(--primary); text-transform: uppercase;">${escapeHtml(state.settings.restaurantName)}</div>
        <div style="font-size: 1.35rem; font-weight: 900; margin: 4px 0 8px;">${escapeHtml(t.label)}</div>
        <div class="qr-svg-wrap" style="margin: 8px auto;">
          <img src="/api/owner/tables/${t.id}/qr.svg?t=${encodeURIComponent(t.qrToken)}" alt="QR for ${escapeHtml(t.label)}" width="170" height="170" />
        </div>
        <div style="font-size: 0.82rem; font-weight: 600; margin-top: 6px;">Scan to Order &amp; Call Waiter</div>
        <div class="no-print" style="margin-top: 10px; display: flex; flex-direction: column; gap: 6px;">
          <a href="${escapeHtml(t.menuUrl)}" target="_blank" style="font-size: 0.78rem; color: var(--info); word-break: break-all;">${escapeHtml(t.menuUrl)}</a>
          <div style="display: flex; gap: 6px; justify-content: center; flex-wrap: wrap;">
            <button type="button" class="btn btn-secondary btn-sm" data-regen-qr="${t.id}">New QR</button>
            <button type="button" class="btn btn-secondary btn-sm" data-toggle-table="${t.id}" data-next-active="${!t.active}">
              ${t.active ? 'Disable' : 'Enable'}
            </button>
            <button type="button" class="btn btn-secondary btn-sm" data-delete-table="${t.id}">Delete</button>
          </div>
        </div>
      </div>`;
  }

  function renderTablesTab() {
    const hint = document.getElementById('qr-base-url-hint');
    const lanText = state.lanUrls.length > 0 ? ` · Wi-Fi LAN: ${state.lanUrls.join(', ')}` : '';
    hint.textContent = `QR Base URL: ${state.baseUrl}${lanText}`;

    // Branch select for the add-table form
    const branchSel = document.getElementById('new-table-branch');
    branchSel.innerHTML = state.branches
      .map((b) => `<option value="${b.id}">${escapeHtml(b.name)}</option>`)
      .join('');

    const grid = document.getElementById('owner-qr-grid');
    const branches = state.branches.length > 0
      ? state.branches
      : [{ id: 0, name: 'Branch', address: '' }];
    grid.innerHTML = branches
      .map((b) => {
        const tables = state.tables.filter((t) => (b.id === 0 ? true : t.branchId === b.id));
        if (tables.length === 0) return '';
        return `
        <div style="grid-column: 1 / -1; margin: 8px 0 2px;">
          <h3 style="margin: 0;">${escapeHtml(b.name)}</h3>
          ${b.address ? `<div style="font-size: 0.85rem; color: var(--muted);">${escapeHtml(b.address)}</div>` : ''}
        </div>
        ${tables.map(tableCard).join('')}`;
      })
      .join('');
  }

  function renderReviewsTab() {
    const filter = document.getElementById('review-branch-filter');
    filter.innerHTML =
      '<option value="0">All Branches</option>' +
      state.branches.map((b) => `<option value="${b.id}">${escapeHtml(b.name)}</option>`).join('');
    filter.value = String(state.branchFilter);

    const slaMs = (Number(state.settings.slaMinutes) || 30) * 60 * 1000;
    const reviewed = state.completedOrders.filter((o) => o.review);
    const avgRating =
      reviewed.length > 0
        ? (reviewed.reduce((s, o) => s + o.review.rating, 0) / reviewed.length).toFixed(1)
        : '—';
    const lateCount = state.completedOrders.filter(
      (o) => (o.servedAt || o.createdAt) - o.createdAt >= slaMs
    ).length;

    document.getElementById('review-stats').innerHTML = `
      <div class="card">
        <div style="font-size: 0.82rem; color: var(--muted);">Average Rating</div>
        <div style="font-size: 1.6rem; font-weight: 900; color: #d97706;">★ ${avgRating}</div>
      </div>
      <div class="card">
        <div style="font-size: 0.82rem; color: var(--muted);">Total Reviews</div>
        <div style="font-size: 1.6rem; font-weight: 900;">${reviewed.length}</div>
      </div>
      <div class="card">
        <div style="font-size: 0.82rem; color: var(--muted);">Served Orders</div>
        <div style="font-size: 1.6rem; font-weight: 900;">${state.completedOrders.length}</div>
      </div>
      <div class="card">
        <div style="font-size: 0.82rem; color: var(--muted);">Late (&gt;${state.settings.slaMinutes}m)</div>
        <div style="font-size: 1.6rem; font-weight: 900; color: ${lateCount > 0 ? 'var(--danger)' : 'var(--success)'};">${lateCount}</div>
      </div>`;

    const salesEl = document.getElementById('item-sales-list');
    const totalQty = state.itemSales.reduce((sum, r) => sum + r.quantitySold, 0);
    const totalRevenue = state.itemSales.reduce((sum, r) => sum + r.revenue, 0);
    salesEl.innerHTML = `
      <div class="card">
        <h3 style="margin-top: 0;">Item Sales <span style="font-size: 0.8rem; color: var(--muted); font-weight: 600;">(Served orders only)</span></h3>
        ${state.itemSales.length === 0
          ? '<div style="color: var(--muted);">Abhi koi item sell nahi hua.</div>'
          : `<table style="width: 100%; border-collapse: collapse; font-size: 0.92rem;">
              <thead><tr style="text-align: left; color: var(--muted);">
                <th style="padding: 6px 4px;">Item</th>
                <th style="padding: 6px 4px;">Sold</th>
                <th style="padding: 6px 4px;">Revenue</th>
              </tr></thead>
              <tbody>
                ${state.itemSales.map((r) => `
                  <tr style="border-top: 1px solid var(--border);">
                    <td style="padding: 6px 4px; font-weight: 700;">${escapeHtml(r.name)}</td>
                    <td style="padding: 6px 4px;">${r.quantitySold}</td>
                    <td style="padding: 6px 4px; font-weight: 700;">${formatPrice(r.revenue, state.settings.currency)}</td>
                  </tr>`).join('')}
                <tr style="border-top: 2px solid var(--border); font-weight: 900;">
                  <td style="padding: 6px 4px;">Total</td>
                  <td style="padding: 6px 4px;">${totalQty}</td>
                  <td style="padding: 6px 4px;">${formatPrice(totalRevenue, state.settings.currency)}</td>
                </tr>
              </tbody>
            </table>`}
      </div>`;

    const list = document.getElementById('completed-orders-list');
    if (state.completedOrders.length === 0) {
      list.innerHTML = '<div class="card">Abhi koi completed (Served) order nahi hai.</div>';
      return;
    }

    list.innerHTML = state.completedOrders
      .map((o) => {
        const elapsedMs = (o.servedAt || o.createdAt) - o.createdAt;
        const wasLate = elapsedMs >= slaMs;
        return `
        <div class="card" style="margin-bottom: 10px;">
          <div style="display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 8px;">
            <div>
              <strong>${escapeHtml(o.orderNumber)}</strong> · Table ${o.tableNumber} · ${formatPrice(o.totalAmount, state.settings.currency)}
            </div>
            <div style="display: flex; align-items: center; gap: 8px;">
              ${wasLate ? `<span class="badge badge-danger">Late (&gt;${state.settings.slaMinutes}m)</span>` : '<span class="badge badge-ready">On Time</span>'}
              <span class="timer-chip">${formatDuration(elapsedMs)}</span>
            </div>
          </div>
          <div style="font-size: 0.88rem; color: var(--muted); margin-top: 6px;">
            ${o.items.map((i) => `${i.quantity}× ${escapeHtml(i.name)}`).join(', ')}
          </div>
          ${
            o.review
              ? `<div style="margin-top: 10px; padding: 10px; border-radius: 10px; background: #fffbeb; border: 1px solid #fde68a;">
                  <strong style="color: #b45309;">${'★'.repeat(o.review.rating)}${'☆'.repeat(5 - o.review.rating)} (${o.review.rating}/5)</strong>
                  ${o.review.comment ? `<div style="margin-top: 4px;">"${escapeHtml(o.review.comment)}"</div>` : ''}
                </div>`
              : '<div style="margin-top: 8px; font-size: 0.82rem; color: var(--muted);">No customer review submitted yet.</div>'
          }
        </div>`;
      })
      .join('');
  }

  function renderBranchesSection() {
    const list = document.getElementById('branch-list');
    list.innerHTML = state.branches
      .map(
        (b) => `
      <div class="card" style="margin-bottom: 10px; padding: 12px;">
        <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 8px; align-items: end;">
          <div class="field" style="margin-bottom: 0;">
            <label>Name</label>
            <input class="input" type="text" data-branch-name="${b.id}" value="${escapeHtml(b.name)}" />
          </div>
          <div class="field" style="margin-bottom: 0;">
            <label>City</label>
            <input class="input" type="text" data-branch-city="${b.id}" value="${escapeHtml(b.city)}" />
          </div>
          <div class="field" style="margin-bottom: 0;">
            <label>Address</label>
            <input class="input" type="text" data-branch-address="${b.id}" value="${escapeHtml(b.address)}" />
          </div>
          <button type="button" class="btn btn-secondary btn-sm" data-save-branch="${b.id}">Save</button>
        </div>
      </div>`
      )
      .join('');
  }

  function renderSettingsTab() {
    document.getElementById('set-name').value = state.settings.restaurantName;
    document.getElementById('set-currency').value = state.settings.currency;
    document.getElementById('set-sla').value = state.settings.slaMinutes;
    document.getElementById('set-staff-pin').value = state.settings.staffPin;
    document.getElementById('set-owner-pin').value = state.settings.ownerPin;
    document.getElementById('set-base-url').value = state.settings.baseUrl || '';
  }

  function renderAll() {
    document.getElementById('owner-restaurant-name').textContent = `${state.settings.restaurantName} — Owner`;
    renderMenuTab();
    renderTablesTab();
    renderReviewsTab();
    renderSettingsTab();
    renderBranchesSection();
  }

  function switchTab(tab) {
    state.activeTab = tab;
    document.querySelectorAll('[data-owner-tab]').forEach((b) => {
      b.classList.toggle('active', b.dataset.ownerTab === tab);
    });
    ['menu', 'tables', 'reviews', 'settings'].forEach((t) => {
      document.getElementById(`owner-tab-${t}`).style.display = t === tab ? 'block' : 'none';
    });
  }

  // Live updates: the server broadcasts order/review/menu events; refresh
  // the Reviews tab when they arrive (other tabs keep their form state).
  let ownerEvents = null;
  let ownerReloadTimer = null;
  function startOwnerEvents() {
    if (ownerEvents) return;
    ownerEvents = new EventSource('/api/events/owner');
    // The server sends only named events, so subscribe to each one.
    // (onmessage only fires for unnamed messages and would never run.)
    const scheduleReload = () => {
      if (state.activeTab !== 'reviews') return;
      clearTimeout(ownerReloadTimer);
      ownerReloadTimer = setTimeout(() => {
        loadBootstrap().catch(() => {});
      }, 500);
    };
    for (const event of [
      'order:created',
      'order:updated',
      'review:submitted',
      'waiter:called',
      'waiter:handled',
      'menu:updated',
      'settings:updated',
      'branches:updated'
    ]) {
      ownerEvents.addEventListener(event, scheduleReload);
    }
  }

  async function loadBootstrap() {
    const q = state.branchFilter ? `?branch=${state.branchFilter}` : '';
    const data = await api(`/api/owner/bootstrap${q}`);
    state.settings = data.settings;
    state.baseUrl = data.baseUrl;
    state.lanUrls = data.lanUrls || [];
    state.branches = data.branches || [];
    state.tables = data.tables;
    state.menuItems = data.menuItems;
    state.completedOrders = data.completedOrders;
    state.itemSales = data.itemSales || [];

    document.getElementById('owner-login-card').style.display = 'none';
    document.getElementById('owner-workspace').style.display = 'block';
    document.getElementById('owner-controls').style.display = 'flex';
    renderAll();
    startOwnerEvents();
  }

  function bindEvents() {
    document.getElementById('owner-login-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const pin = document.getElementById('owner-pin-input').value;
      try {
        await api('/api/auth/login', {
          method: 'POST',
          body: JSON.stringify({ role: 'owner', pin })
        });
        document.getElementById('owner-pin-input').value = '';
        await loadBootstrap();
      } catch (err) {
        showToast(err.message, true);
      }
    });

    document.getElementById('owner-logout-btn').addEventListener('click', async () => {
      if (ownerEvents) {
        ownerEvents.close();
        ownerEvents = null;
      }
      await api('/api/auth/logout', { method: 'POST' });
      document.getElementById('owner-workspace').style.display = 'none';
      document.getElementById('owner-controls').style.display = 'none';
      document.getElementById('owner-login-card').style.display = 'block';
    });

    document.getElementById('add-menu-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const res = await api('/api/owner/menu', {
          method: 'POST',
          body: JSON.stringify({
            category: document.getElementById('new-item-category').value,
            name: document.getElementById('new-item-name').value,
            price: Number(document.getElementById('new-item-price').value),
            description: document.getElementById('new-item-desc').value
          })
        });
        state.menuItems.push(res.item);
        e.target.reset();
        renderMenuTab();
        showToast('Menu item added');
      } catch (err) {
        showToast(err.message, true);
      }
    });

    document.getElementById('add-table-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const res = await api('/api/owner/tables', {
          method: 'POST',
          body: JSON.stringify({
            branchId: Number(document.getElementById('new-table-branch').value),
            number: Number(document.getElementById('new-table-number').value),
            label: document.getElementById('new-table-label').value
          })
        });
        state.tables.push(res.table);
        state.tables.sort((a, b) => a.number - b.number);
        e.target.reset();
        renderTablesTab();
        showToast(`${res.table.label} added`);
      } catch (err) {
        showToast(err.message, true);
      }
    });

    document.getElementById('review-branch-filter').addEventListener('change', async (e) => {
      state.branchFilter = Number(e.target.value) || 0;
      await loadBootstrap();
      switchTab('reviews');
    });

    document.getElementById('add-branch-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const res = await api('/api/owner/branches', {
          method: 'POST',
          body: JSON.stringify({
            name: document.getElementById('new-branch-name').value,
            city: document.getElementById('new-branch-city').value,
            address: document.getElementById('new-branch-address').value
          })
        });
        state.branches.push(res.branch);
        e.target.reset();
        renderAll();
        showToast(`${res.branch.name} added`);
      } catch (err) {
        showToast(err.message, true);
      }
    });

    document.getElementById('print-qr-btn').addEventListener('click', () => window.print());

    document.getElementById('owner-settings-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await api('/api/owner/settings', {
          method: 'PUT',
          body: JSON.stringify({
            restaurantName: document.getElementById('set-name').value,
            currency: document.getElementById('set-currency').value,
            slaMinutes: Number(document.getElementById('set-sla').value),
            staffPin: document.getElementById('set-staff-pin').value,
            ownerPin: document.getElementById('set-owner-pin').value,
            baseUrl: document.getElementById('set-base-url').value
          })
        });
        await loadBootstrap();
        showToast('Settings saved');
      } catch (err) {
        showToast(err.message, true);
      }
    });

    document.getElementById('close-edit-modal').addEventListener('click', () => {
      document.getElementById('edit-item-modal').style.display = 'none';
    });

    document.getElementById('edit-item-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const id = Number(document.getElementById('edit-item-id').value);
      try {
        const res = await api(`/api/owner/menu/${id}`, {
          method: 'PATCH',
          body: JSON.stringify({
            category: document.getElementById('edit-item-category').value,
            name: document.getElementById('edit-item-name').value,
            price: Number(document.getElementById('edit-item-price').value),
            description: document.getElementById('edit-item-desc').value
          })
        });
        const idx = state.menuItems.findIndex((m) => m.id === id);
        if (idx !== -1) state.menuItems[idx] = res.item;
        document.getElementById('edit-item-modal').style.display = 'none';
        renderMenuTab();
        showToast('Item updated');
      } catch (err) {
        showToast(err.message, true);
      }
    });

    document.addEventListener('click', async (e) => {
      const saveBranch = e.target.closest('[data-save-branch]');
      if (saveBranch) {
        const id = Number(saveBranch.dataset.saveBranch);
        try {
          const res = await api(`/api/owner/branches/${id}`, {
            method: 'PATCH',
            body: JSON.stringify({
              name: document.querySelector(`[data-branch-name="${id}"]`).value,
              city: document.querySelector(`[data-branch-city="${id}"]`).value,
              address: document.querySelector(`[data-branch-address="${id}"]`).value
            })
          });
          const idx = state.branches.findIndex((b) => b.id === id);
          if (idx !== -1) state.branches[idx] = res.branch;
          renderAll();
          showToast('Branch updated');
        } catch (err) {
          showToast(err.message, true);
        }
        return;
      }

      const tabBtn = e.target.closest('[data-owner-tab]');
      if (tabBtn) {
        switchTab(tabBtn.dataset.ownerTab);
        if (tabBtn.dataset.ownerTab === 'reviews') {
          await loadBootstrap();
          switchTab('reviews');
        }
        return;
      }

      const toggleAvail = e.target.closest('[data-toggle-avail]');
      if (toggleAvail) {
        const id = Number(toggleAvail.dataset.toggleAvail);
        const isAvailable = toggleAvail.dataset.nextAvail === 'true';
        try {
          const res = await api(`/api/owner/menu/${id}`, {
            method: 'PATCH',
            body: JSON.stringify({ isAvailable })
          });
          const idx = state.menuItems.findIndex((m) => m.id === id);
          if (idx !== -1) state.menuItems[idx] = res.item;
          renderMenuTab();
          showToast(isAvailable ? 'Marked Available' : 'Marked Sold Out');
        } catch (err) {
          showToast(err.message, true);
        }
        return;
      }

      const editBtn = e.target.closest('[data-edit-item]');
      if (editBtn) {
        const item = state.menuItems.find((m) => m.id === Number(editBtn.dataset.editItem));
        if (!item) return;
        document.getElementById('edit-item-id').value = item.id;
        document.getElementById('edit-item-category').value = item.category;
        document.getElementById('edit-item-name').value = item.name;
        document.getElementById('edit-item-price').value = item.price;
        document.getElementById('edit-item-desc').value = item.description;
        document.getElementById('edit-item-modal').style.display = 'flex';
        return;
      }

      const delItem = e.target.closest('[data-delete-item]');
      if (delItem) {
        const id = Number(delItem.dataset.deleteItem);
        try {
          await api(`/api/owner/menu/${id}`, { method: 'DELETE' });
          state.menuItems = state.menuItems.filter((m) => m.id !== id);
          renderMenuTab();
          showToast('Item deleted');
        } catch (err) {
          showToast(err.message, true);
        }
        return;
      }

      const regenBtn = e.target.closest('[data-regen-qr]');
      if (regenBtn) {
        const id = Number(regenBtn.dataset.regenQr);
        try {
          const res = await api(`/api/owner/tables/${id}/regenerate-qr`, { method: 'POST' });
          const idx = state.tables.findIndex((t) => t.id === id);
          if (idx !== -1) state.tables[idx] = res.table;
          renderTablesTab();
          showToast('New QR code generated');
        } catch (err) {
          showToast(err.message, true);
        }
        return;
      }

      const toggleTable = e.target.closest('[data-toggle-table]');
      if (toggleTable) {
        const id = Number(toggleTable.dataset.toggleTable);
        const active = toggleTable.dataset.nextActive === 'true';
        try {
          const res = await api(`/api/owner/tables/${id}`, {
            method: 'PATCH',
            body: JSON.stringify({ active })
          });
          const idx = state.tables.findIndex((t) => t.id === id);
          if (idx !== -1) state.tables[idx] = res.table;
          renderTablesTab();
        } catch (err) {
          showToast(err.message, true);
        }
        return;
      }

      const delTable = e.target.closest('[data-delete-table]');
      if (delTable) {
        const id = Number(delTable.dataset.deleteTable);
        try {
          await api(`/api/owner/tables/${id}`, { method: 'DELETE' });
          state.tables = state.tables.filter((t) => t.id !== id);
          renderTablesTab();
          showToast('Table deleted');
        } catch (err) {
          showToast(err.message, true);
        }
      }
    });
  }

  async function init() {
    bindEvents();
    try {
      const auth = await api('/api/auth/status');
      if (auth.isOwner) {
        await loadBootstrap();
      } else {
        document.getElementById('owner-login-card').style.display = 'block';
      }
    } catch {
      document.getElementById('owner-login-card').style.display = 'block';
    }
  }

  init();
})();
