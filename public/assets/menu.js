(function () {
  const { api, escapeHtml, formatPrice, formatDuration, showToast } = QRApp;

  function getTableToken() {
    const match = window.location.pathname.match(/\/m\/([^/]+)/);
    if (match) return decodeURIComponent(match[1]);
    const params = new URLSearchParams(window.location.search);
    return params.get('t') || params.get('token') || '';
  }

  function getOrCreateSessionId(token) {
    const key = `qr_session_${token}`;
    let id = localStorage.getItem(key);
    if (!id) {
      id = (crypto.randomUUID ? crypto.randomUUID() : `sess-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
      localStorage.setItem(key, id);
    }
    return id;
  }

  function newIdempotencyKey() {
    return crypto.randomUUID
      ? crypto.randomUUID()
      : `idem-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  }

  const state = {
    token: getTableToken(),
    sessionId: '',
    settings: { restaurantName: 'Restaurant', currency: 'Rs.', slaMinutes: 30 },
    table: null,
    branch: null,
    menuItems: [],
    orders: [],
    pendingCall: null,
    activeCategory: 'All',
    activeView: 'menu',
    cart: {}, // menuItemId -> quantity
    checkoutKey: newIdempotencyKey(),
    submittingOrder: false,
    callingWaiter: false,
    draftRatings: {}, // orderId -> stars
    draftComments: {} // orderId -> text
  };

  function cartStorageKey() {
    return `qr_cart_${state.token}`;
  }

  function loadCart() {
    try {
      const raw = localStorage.getItem(cartStorageKey());
      state.cart = raw ? JSON.parse(raw) : {};
    } catch {
      state.cart = {};
    }
  }

  function saveCart() {
    localStorage.setItem(cartStorageKey(), JSON.stringify(state.cart));
    state.checkoutKey = newIdempotencyKey();
  }

  function renderHeader() {
    const branchLabel = state.branch ? state.branch.name : '';
    document.title = state.table
      ? `${branchLabel ? `${branchLabel} · ` : ''}${state.table.label} — ${state.settings.restaurantName}`
      : state.settings.restaurantName;
    document.getElementById('restaurant-name').textContent = state.settings.restaurantName;
    document.getElementById('table-badge').textContent = state.table
      ? `${branchLabel ? `${branchLabel} · ` : ''}${state.table.label}`
      : 'Invalid Table';
    document.getElementById('cart-table-label').textContent = state.table
      ? `${branchLabel ? `${branchLabel} · ` : ''}${state.table.label}`
      : 'Table';

    const bellBtn = document.getElementById('waiter-bell-btn');
    const bellLabel = document.getElementById('waiter-bell-label');
    const banner = document.getElementById('waiter-banner');

    if (state.pendingCall) {
      bellBtn.classList.add('pending');
      bellLabel.textContent = 'Waiter Called (Pending)';
      banner.style.display = 'block';
      banner.textContent = `🔔 Waiter ko bula diya gaya hai (${state.table.label}). Request handle hone par aap dobara bell daba sakenge.`;
    } else {
      bellBtn.classList.remove('pending');
      bellLabel.textContent = 'Waiter Bulayein';
      if (!banner.dataset.tempNotice) {
        banner.style.display = 'none';
      }
    }
  }

  function renderCategories() {
    const categories = ['All', ...new Set(state.menuItems.map((m) => m.category))];
    if (!categories.includes(state.activeCategory)) {
      state.activeCategory = 'All';
    }
    const strip = document.getElementById('category-strip');
    strip.innerHTML = categories
      .map(
        (cat) => `
      <button type="button" class="tab-btn ${cat === state.activeCategory ? 'active' : ''}" data-category="${escapeHtml(cat)}">
        ${escapeHtml(cat)}
      </button>`
      )
      .join('');
  }

  function renderMenu() {
    renderCategories();
    const list = document.getElementById('menu-list');
    const filtered = state.menuItems.filter(
      (item) => state.activeCategory === 'All' || item.category === state.activeCategory
    );

    if (filtered.length === 0) {
      list.innerHTML = '<div class="card">No items in this category yet.</div>';
      return;
    }

    list.innerHTML = filtered
      .map((item) => {
        const qty = state.cart[item.id] || 0;
        const soldOut = !item.isAvailable;
        return `
        <div class="menu-item-card ${soldOut ? 'sold-out' : ''}">
          <div style="flex: 1;">
            <div style="font-size: 0.76rem; font-weight: 700; color: var(--primary); text-transform: uppercase;">${escapeHtml(item.category)}</div>
            <div style="font-weight: 700; font-size: 1.02rem; margin-top: 2px;">${escapeHtml(item.name)}</div>
            ${item.description ? `<div style="font-size: 0.85rem; color: var(--muted); margin-top: 2px;">${escapeHtml(item.description)}</div>` : ''}
            <div style="font-weight: 800; margin-top: 6px;">${formatPrice(item.price, state.settings.currency)}</div>
          </div>
          <div>
            ${
              soldOut
                ? '<span class="badge badge-served">Sold Out</span>'
                : qty === 0
                  ? `<button type="button" class="btn btn-primary btn-sm" data-add-item="${item.id}">+ Add</button>`
                  : `<div class="stepper">
                      <button type="button" data-dec-item="${item.id}">−</button>
                      <span style="min-width: 18px; text-align: center; font-weight: 800;">${qty}</span>
                      <button type="button" data-inc-item="${item.id}" ${qty >= MAX_QTY_PER_ITEM ? 'disabled' : ''}>+</button>
                    </div>`
            }
          </div>
        </div>`;
      })
      .join('');
  }

  // Items that went sold out (or were removed) while sitting in the cart
  // are dropped from the order — but the customer must be told, not
  // silently charged less. Toast once per distinct set of removed items.
  let lastRemovedKey = '';
  function getCartEntries() {
    const byId = new Map(state.menuItems.map((m) => [m.id, m]));
    const entries = [];
    const removed = [];
    for (const [idStr, qty] of Object.entries(state.cart)) {
      const item = byId.get(Number(idStr));
      if (item && item.isAvailable && qty > 0) {
        entries.push({ item, quantity: qty });
      } else if (qty > 0) {
        removed.push(item ? item.name : 'An item');
      }
    }
    if (removed.length > 0) {
      const key = removed.slice().sort().join('|');
      if (key !== lastRemovedKey) {
        lastRemovedKey = key;
        showToast(`${removed.join(', ')} is now sold out and was removed from your cart.`, true);
      }
    } else {
      lastRemovedKey = '';
    }
    return entries;
  }

  function renderCartBar() {
    const entries = getCartEntries();
    const bar = document.getElementById('cart-bar');
    if (entries.length === 0 || state.activeView !== 'menu') {
      bar.style.display = 'none';
      return;
    }
    const count = entries.reduce((sum, e) => sum + e.quantity, 0);
    const total = entries.reduce((sum, e) => sum + e.item.price * e.quantity, 0);
    document.getElementById('cart-summary').textContent =
      `${count} item${count > 1 ? 's' : ''} · ${formatPrice(total, state.settings.currency)}`;
    bar.style.display = 'flex';
  }

  function renderCartModal() {
    const entries = getCartEntries();
    const list = document.getElementById('cart-items-list');
    if (entries.length === 0) {
      document.getElementById('cart-modal').style.display = 'none';
      return;
    }
    const total = entries.reduce((sum, e) => sum + e.item.price * e.quantity, 0);
    list.innerHTML = entries
      .map(
        ({ item, quantity }) => `
      <div style="display: flex; justify-content: space-between; align-items: center; padding: 10px 0; border-bottom: 1px solid var(--border);">
        <div>
          <div style="font-weight: 700;">${escapeHtml(item.name)}</div>
          <div style="font-size: 0.84rem; color: var(--muted);">${formatPrice(item.price, state.settings.currency)} × ${quantity}</div>
        </div>
        <div class="stepper">
          <button type="button" data-dec-item="${item.id}">−</button>
          <span style="min-width: 18px; text-align: center; font-weight: 800;">${quantity}</span>
          <button type="button" data-inc-item="${item.id}" ${quantity >= MAX_QTY_PER_ITEM ? 'disabled' : ''}>+</button>
        </div>
      </div>`
      )
      .join('');
    document.getElementById('cart-total-amount').textContent = formatPrice(total, state.settings.currency);
  }

  function statusBadgeClass(status) {
    return `badge badge-${status.toLowerCase()}`;
  }

  function renderOrders() {
    const activeCount = state.orders.filter((o) => o.status !== 'Served').length;
    const badge = document.getElementById('orders-count-badge');
    badge.textContent = state.orders.length > 0 ? `(${activeCount || state.orders.length})` : '';

    const container = document.getElementById('orders-list');
    if (state.orders.length === 0) {
      container.innerHTML = `
        <div class="card" style="text-align: center; padding: 28px 16px;">
          <div style="font-weight: 700; margin-bottom: 6px;">Abhi koi order nahi hai</div>
          <div style="color: var(--muted); font-size: 0.9rem; margin-bottom: 14px;">Menu se items select karke Place Order karein.</div>
          <button type="button" class="btn btn-primary btn-sm" id="go-menu-btn">Browse Menu</button>
        </div>`;
      const goBtn = document.getElementById('go-menu-btn');
      if (goBtn) goBtn.onclick = () => switchView('menu');
      return;
    }

    const steps = ['New', 'Preparing', 'Ready', 'Served'];
    container.innerHTML = state.orders
      .map((order) => {
        const endTs = order.servedAt || Date.now();
        const elapsed = formatDuration(endTs - order.createdAt);
        const stepIdx = steps.indexOf(order.status);
        const rating = state.draftRatings[order.id] || 0;
        const comment = state.draftComments[order.id] || '';

        let reviewBlock = '';
        if (order.status === 'Served') {
          if (order.review) {
            reviewBlock = `
              <div style="margin-top: 12px; padding: 12px; border-radius: 10px; background: var(--success-soft); color: var(--success);">
                <div style="font-weight: 800;">Shukriya! Review Saved (${'★'.repeat(order.review.rating)}${'☆'.repeat(5 - order.review.rating)})</div>
                ${order.review.comment ? `<div style="font-size: 0.88rem; margin-top: 4px; color: var(--text);">"${escapeHtml(order.review.comment)}"</div>` : ''}
              </div>`;
          } else {
            reviewBlock = `
              <div style="margin-top: 12px; padding: 12px; border-radius: 12px; background: var(--surface-alt); border: 1px solid var(--border);">
                <div style="font-weight: 800; margin-bottom: 6px;">Order Served! Apna experience rate karein:</div>
                <div class="star-row" data-review-stars="${order.id}">
                  ${[1, 2, 3, 4, 5]
                    .map(
                      (n) =>
                        `<button type="button" class="star-btn ${n <= rating ? 'active' : ''}" data-order-id="${order.id}" data-star="${n}">★</button>`
                    )
                    .join('')}
                </div>
                <textarea class="input" rows="2" placeholder="Optional comment..." style="margin-top: 8px;" data-review-comment="${order.id}">${escapeHtml(comment)}</textarea>
                <button type="button" class="btn btn-primary btn-sm" style="margin-top: 8px; width: 100%;" data-submit-review="${order.id}" ${rating === 0 ? 'disabled' : ''}>
                  Submit Review
                </button>
              </div>`;
          }
        }

        return `
        <div class="card" style="margin-bottom: 12px;">
          <div style="display: flex; justify-content: space-between; align-items: center; gap: 8px;">
            <div>
              <strong style="font-size: 1.05rem;">Order ${escapeHtml(order.orderNumber)}</strong>
              <span class="badge ${statusBadgeClass(order.status)}" style="margin-left: 6px;">${escapeHtml(order.status)}</span>
            </div>
            <span class="timer-chip" data-order-timer="${order.id}">${elapsed}</span>
          </div>

          <div style="display: grid; grid-template-columns: repeat(4, 1fr); gap: 4px; margin: 12px 0;">
            ${steps
              .map(
                (st, idx) => `
              <div style="text-align: center; font-size: 0.72rem; font-weight: 700; padding: 5px 2px; border-radius: 6px; background: ${idx <= stepIdx ? 'var(--primary-soft)' : 'var(--surface-alt)'}; color: ${idx <= stepIdx ? 'var(--primary)' : 'var(--muted)'};">
                ${st}
              </div>`
              )
              .join('')}
          </div>

          <div style="font-size: 0.92rem;">
            ${order.items
              .map(
                (it) =>
                  `<div style="display: flex; justify-content: space-between; padding: 2px 0;">
                    <span>${it.quantity} × ${escapeHtml(it.name)}</span>
                    <span>${formatPrice(it.price * it.quantity, state.settings.currency)}</span>
                  </div>`
              )
              .join('')}
          </div>
          ${order.notes ? `<div style="font-size: 0.82rem; color: var(--muted); margin-top: 6px;">Note: ${escapeHtml(order.notes)}</div>` : ''}
          <div style="display: flex; justify-content: space-between; font-weight: 800; margin-top: 8px; padding-top: 8px; border-top: 1px solid var(--border);">
            <span>Total</span>
            <span>${formatPrice(order.totalAmount, state.settings.currency)}</span>
          </div>
          ${reviewBlock}
        </div>`;
      })
      .join('');
  }

  function switchView(view) {
    state.activeView = view;
    document.getElementById('tab-menu').classList.toggle('active', view === 'menu');
    document.getElementById('tab-orders').classList.toggle('active', view === 'orders');
    document.getElementById('view-menu').style.display = view === 'menu' ? 'block' : 'none';
    document.getElementById('view-orders').style.display = view === 'orders' ? 'block' : 'none';
    renderCartBar();
  }

  const MAX_QTY_PER_ITEM = 50; // the server rejects more than 50 per item
  function updateQty(itemId, delta) {
    const next = (state.cart[itemId] || 0) + delta;
    if (next <= 0) {
      delete state.cart[itemId];
    } else {
      state.cart[itemId] = Math.min(next, MAX_QTY_PER_ITEM);
    }
    saveCart();
    renderMenu();
    renderCartBar();
    renderCartModal();
  }

  function upsertOrder(order) {
    if (order.clientSessionId !== state.sessionId) return;
    const idx = state.orders.findIndex((o) => o.id === order.id);
    if (idx === -1) {
      state.orders.unshift(order);
    } else {
      state.orders[idx] = order;
    }
    renderOrders();
  }

  async function handlePlaceOrder() {
    if (state.submittingOrder) return;
    const entries = getCartEntries();
    if (entries.length === 0) return;

    const btn = document.getElementById('place-order-btn');
    state.submittingOrder = true;
    btn.disabled = true;
    btn.textContent = 'Placing Order...';

    try {
      const notes = document.getElementById('order-notes').value;
      const result = await api('/api/customer/orders', {
        method: 'POST',
        body: JSON.stringify({
          tableToken: state.token,
          clientSessionId: state.sessionId,
          idempotencyKey: state.checkoutKey,
          notes,
          items: entries.map((e) => ({ menuItemId: e.item.id, quantity: e.quantity }))
        })
      });
      state.cart = {};
      saveCart();
      document.getElementById('order-notes').value = '';
      document.getElementById('cart-modal').style.display = 'none';
      upsertOrder(result.order);
      switchView('orders');
      renderMenu();
      renderCartBar();
      showToast(`Order ${result.order.orderNumber} placed!`);
    } catch (err) {
      showToast(err.message, true);
    } finally {
      state.submittingOrder = false;
      btn.disabled = false;
      btn.textContent = 'Place Order';
    }
  }

  async function handleWaiterBell() {
    if (state.callingWaiter) return;
    if (state.pendingCall) {
      showToast('Waiter ko pehle hi bula diya gaya hai (Pending)');
      return;
    }

    state.callingWaiter = true;
    try {
      const res = await api('/api/customer/waiter-call', {
        method: 'POST',
        body: JSON.stringify({
          tableToken: state.token,
          clientSessionId: state.sessionId
        })
      });
      state.pendingCall = res.call;
      renderHeader();
      showToast(res.alreadyPending ? 'Waiter call already pending' : 'Waiter ko bula diya gaya hai!');
    } catch (err) {
      showToast(err.message, true);
    } finally {
      state.callingWaiter = false;
    }
  }

  async function handleSubmitReview(orderId) {
    const rating = state.draftRatings[orderId];
    const comment = state.draftComments[orderId] || '';
    if (!rating) return;
    try {
      const res = await api('/api/customer/reviews', {
        method: 'POST',
        body: JSON.stringify({
          orderId,
          clientSessionId: state.sessionId,
          rating,
          comment
        })
      });
      const order = state.orders.find((o) => o.id === orderId);
      if (order) {
        order.review = res.review;
      }
      renderOrders();
      showToast('Shukriya! Review saved.');
    } catch (err) {
      showToast(err.message, true);
    }
  }

  // Re-fetch server state (orders, menu, pending waiter call). Used on SSE
  // reconnect and when the tab becomes visible again, so a missed event
  // (e.g. waiter:handled) can't leave the bell stuck on pending.
  async function refreshState() {
    const data = await api(
      `/api/customer/bootstrap?token=${encodeURIComponent(state.token)}&sessionId=${encodeURIComponent(state.sessionId)}`
    );
    state.settings = data.settings;
    state.table = data.table;
    state.branch = data.branch || null;
    state.menuItems = data.menuItems;
    state.orders = data.orders;
    state.pendingCall = data.pendingCall;
    renderHeader();
    renderMenu();
    renderCartBar();
    renderOrders();
  }

  function connectSSE() {
    const es = new EventSource(`/api/events/customer?token=${encodeURIComponent(state.token)}`);
    const dot = document.getElementById('live-dot');

    let sseConnectedOnce = false;
    es.onopen = () => {
      dot.textContent = '● Live';
      dot.style.color = 'var(--success)';
      if (sseConnectedOnce) refreshState().catch(() => {});
      sseConnectedOnce = true;
    };
    es.onerror = () => {
      dot.textContent = '○ Reconnecting...';
      dot.style.color = 'var(--warning)';
    };

    es.addEventListener('order:created', (e) => {
      const { order } = JSON.parse(e.data);
      upsertOrder(order);
    });

    es.addEventListener('order:updated', (e) => {
      const { order } = JSON.parse(e.data);
      upsertOrder(order);
      if (order.clientSessionId === state.sessionId) {
        if (order.status === 'Served') {
          showToast(`Order ${order.orderNumber} served! Please leave a review.`);
          switchView('orders');
        } else {
          showToast(`Order ${order.orderNumber}: ${order.status}`);
        }
      }
    });

    es.addEventListener('waiter:called', (e) => {
      const { call } = JSON.parse(e.data);
      state.pendingCall = call;
      renderHeader();
    });

    es.addEventListener('waiter:handled', () => {
      state.pendingCall = null;
      const banner = document.getElementById('waiter-banner');
      banner.dataset.tempNotice = '1';
      banner.style.display = 'block';
      banner.textContent = '✅ Waiter aapki table par aa rahe hain. Zaroorat ho to dobara bell daba sakte hain.';
      renderHeader();
      setTimeout(() => {
        delete banner.dataset.tempNotice;
        renderHeader();
      }, 5000);
    });

    es.addEventListener('menu:updated', (e) => {
      const { menuItems } = JSON.parse(e.data);
      state.menuItems = menuItems;
      renderMenu();
      renderCartBar();
      renderCartModal();
    });

    es.addEventListener('settings:updated', (e) => {
      const { settings } = JSON.parse(e.data);
      state.settings = settings;
      renderHeader();
      renderMenu();
      renderOrders();
    });
  }

  function bindEvents() {
    document.getElementById('tab-menu').addEventListener('click', () => switchView('menu'));
    document.getElementById('tab-orders').addEventListener('click', () => switchView('orders'));
    document.getElementById('waiter-bell-btn').addEventListener('click', handleWaiterBell);

    document.getElementById('category-strip').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-category]');
      if (!btn) return;
      state.activeCategory = btn.dataset.category;
      renderMenu();
    });

    document.addEventListener('click', (e) => {
      const add = e.target.closest('[data-add-item]');
      if (add) return updateQty(Number(add.dataset.addItem), 1);

      const inc = e.target.closest('[data-inc-item]');
      if (inc) return updateQty(Number(inc.dataset.incItem), 1);

      const dec = e.target.closest('[data-dec-item]');
      if (dec) return updateQty(Number(dec.dataset.decItem), -1);

      const star = e.target.closest('[data-star]');
      if (star) {
        const orderId = Number(star.dataset.orderId);
        state.draftRatings[orderId] = Number(star.dataset.star);
        renderOrders();
        return;
      }

      const submitRev = e.target.closest('[data-submit-review]');
      if (submitRev) {
        handleSubmitReview(Number(submitRev.dataset.submitReview));
      }
    });

    document.addEventListener('input', (e) => {
      const commentBox = e.target.closest('[data-review-comment]');
      if (commentBox) {
        state.draftComments[Number(commentBox.dataset.reviewComment)] = commentBox.value;
      }
    });

    document.getElementById('cart-bar').addEventListener('click', () => {
      renderCartModal();
      document.getElementById('cart-modal').style.display = 'flex';
    });

    document.getElementById('close-cart-btn').addEventListener('click', () => {
      document.getElementById('cart-modal').style.display = 'none';
    });

    document.getElementById('place-order-btn').addEventListener('click', handlePlaceOrder);

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') refreshState().catch(() => {});
    });
    window.addEventListener('focus', () => refreshState().catch(() => {}));

    // Live order timer ticker on customer Orders screen
    setInterval(() => {
      for (const order of state.orders) {
        if (order.status === 'Served') continue;
        const el = document.querySelector(`[data-order-timer="${order.id}"]`);
        if (el) {
          el.textContent = formatDuration(Date.now() - order.createdAt);
        }
      }
    }, 1000);
  }

  async function init() {
    if (!state.token) {
      document.getElementById('app-root').innerHTML =
        '<div class="card" style="margin-top: 20px;">Table QR token missing. Please scan your table QR code again.</div>';
      return;
    }

    state.sessionId = getOrCreateSessionId(state.token);
    loadCart();
    bindEvents();

    try {
      await refreshState();
      connectSSE();
    } catch (err) {
      document.getElementById('app-root').innerHTML =
        `<div class="card" style="margin-top: 20px;">${escapeHtml(err.message)}</div>`;
    }
  }

  init();
})();
