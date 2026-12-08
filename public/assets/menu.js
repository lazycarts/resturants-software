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
    searchQuery: '',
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

  // Toggle the active chip without re-rendering the strip (used by scroll-spy).
  function updateCategoryChips() {
    document.querySelectorAll('#category-strip [data-category]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.category === state.activeCategory);
    });
  }

  // Chevron state for the category strip: ‹ disabled at the start, › at the end.
  function updateStripNav() {
    const strip = document.getElementById('category-strip');
    const prevBtn = document.getElementById('strip-prev');
    const nextBtn = document.getElementById('strip-next');
    if (!strip || !prevBtn || !nextBtn) return;
    const max = strip.scrollWidth - strip.clientWidth;
    prevBtn.disabled = strip.scrollLeft <= 4;
    nextBtn.disabled = strip.scrollLeft >= max - 4;
  }

  // True while a mouse-drag scroll of the strip just happened, so the click
  // that follows the drag doesn't accidentally jump to a category.
  let stripDragged = false;
  // Scroll-spy ignores scroll events briefly after a chip tap, so the
  // smooth scroll to the tapped section doesn't flicker through the
  // categories it passes on the way there.
  let spyPausedUntil = 0;

  // Item action bar: red "RS X | + ADD" bar, stepper when in cart,
  // grey SOLD OUT bar, green "✓ ADDED" flash right after adding.
  let justAddedId = null;
  let justAddedTimer = null;
  function renderItemAction(item, qty, soldOut) {
    if (soldOut) {
      return `<div class="menu-item-action sold-out-bar"><span>Sold Out</span></div>`;
    }
    if (justAddedId === item.id) {
      return `<button type="button" class="menu-item-action added" data-add-item="${item.id}"><span>✓ Added</span></button>`;
    }
    if (qty === 0) {
      return `<button type="button" class="menu-item-action" data-add-item="${item.id}">
        <span>${formatPrice(item.price, state.settings.currency)}</span>
        <span class="menu-item-action-sep">|</span>
        <span>+ Add</span>
      </button>`;
    }
    return `<div class="menu-item-action stepper-bar">
      <button type="button" data-dec-item="${item.id}" aria-label="Decrease quantity">−</button>
      <span class="stepper-qty">${qty}</span>
      <button type="button" data-inc-item="${item.id}" ${qty >= MAX_QTY_PER_ITEM ? 'disabled' : ''} aria-label="Increase quantity">+</button>
    </div>`;
  }

  function renderItemCard(item) {
    const qty = state.cart[item.id] || 0;
    const soldOut = !item.isAvailable;
    return `
      <div class="menu-item-card ${soldOut ? 'sold-out' : ''}">
        <div class="menu-item-body">
          <div class="menu-item-category">${escapeHtml(item.category)}</div>
          <div class="menu-item-name">${escapeHtml(item.name)}</div>
          ${item.description ? `<div class="menu-item-desc">${escapeHtml(item.description)}</div>` : ''}
        </div>
        ${renderItemAction(item, qty, soldOut)}
      </div>`;
  }

  function renderMenu() {
    renderCategories();
    updateStripNav();
    const list = document.getElementById('menu-list');
    const q = state.searchQuery.trim().toLowerCase();

    // Search mode: flat results across all categories.
    if (q) {
      const filtered = state.menuItems.filter((item) => item.name.toLowerCase().includes(q));
      if (filtered.length === 0) {
        list.innerHTML = `<div class="card">No items match "${escapeHtml(state.searchQuery.trim())}".</div>`;
        return;
      }
      list.innerHTML =
        `<div class="search-meta">${filtered.length} result${filtered.length > 1 ? 's' : ''} for "${escapeHtml(state.searchQuery.trim())}"</div>` +
        filtered.map(renderItemCard).join('');
      return;
    }

    if (state.menuItems.length === 0) {
      list.innerHTML = '<div class="card">No items on the menu yet.</div>';
      return;
    }

    // Browse mode: all items grouped by category into sections,
    // so the sticky strip can scroll-spy as the user scrolls.
    const categories = [...new Set(state.menuItems.map((m) => m.category))];
    list.innerHTML = categories
      .map((cat) => {
        const items = state.menuItems.filter((m) => m.category === cat);
        return `
        <section class="menu-section" data-category-section="${escapeHtml(cat)}">
          <h3 class="section-title menu-section-title">${escapeHtml(cat)}</h3>
          ${items.map(renderItemCard).join('')}
        </section>`;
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
    const visible = entries.length > 0 && state.activeView === 'menu';
    document.body.classList.toggle('has-cart-bar', visible);
    if (!visible) {
      bar.style.display = 'none';
      return;
    }
    const count = entries.reduce((sum, e) => sum + e.quantity, 0);
    const total = entries.reduce((sum, e) => sum + e.item.price * e.quantity, 0);
    document.getElementById('cart-summary').textContent =
      `${count} Item${count > 1 ? 's' : ''} | ${formatPrice(total, state.settings.currency)}`;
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
    document.getElementById('menu-search-row').style.display = view === 'menu' ? 'block' : 'none';
    renderCartBar();
  }

  const MAX_QTY_PER_ITEM = 50; // the server rejects more than 50 per item
  function updateQty(itemId, delta) {
    const prevQty = state.cart[itemId] || 0;
    const next = prevQty + delta;
    if (next <= 0) {
      delete state.cart[itemId];
    } else {
      state.cart[itemId] = Math.min(next, MAX_QTY_PER_ITEM);
    }
    saveCart();
    renderMenu();
    renderCartBar();
    renderCartModal();
    // Brief "✓ Added" flash on the action bar when an item is first added.
    if (delta > 0 && prevQty === 0 && state.cart[itemId]) {
      justAddedId = itemId;
      renderMenu();
      clearTimeout(justAddedTimer);
      justAddedTimer = setTimeout(() => {
        justAddedId = null;
        renderMenu();
      }, 900);
    }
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
      if (stripDragged) {
        stripDragged = false;
        return;
      }
      const btn = e.target.closest('[data-category]');
      if (!btn) return;
      const cat = btn.dataset.category;
      // A category tap while searching clears the search first.
      if (state.searchQuery) {
        state.searchQuery = '';
        document.getElementById('menu-search').value = '';
        renderMenu();
      }
      state.activeCategory = cat;
      updateCategoryChips();
      spyPausedUntil = Date.now() + 700;
      if (cat === 'All') {
        if (typeof window.scrollTo === 'function') window.scrollTo({ top: 0, behavior: 'smooth' });
        return;
      }
      const section = document.querySelector(
        `[data-category-section="${window.CSS && CSS.escape ? CSS.escape(cat) : cat}"]`
      );
      if (section && typeof section.scrollIntoView === 'function') {
        section.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
      if (typeof btn.scrollIntoView === 'function') {
        btn.scrollIntoView({ behavior: 'smooth', inline: 'nearest', block: 'nearest' });
      }
    });

    // Live search: filters items by name as you type.
    document.getElementById('menu-search').addEventListener('input', (e) => {
      state.searchQuery = e.target.value;
      renderMenu();
    });

    // Scroll-spy: highlight the category chip for the section in view.
    let spyTicking = false;
    window.addEventListener(
      'scroll',
      () => {
        if (spyTicking) return;
        spyTicking = true;
        requestAnimationFrame(() => {
          spyTicking = false;
          if (state.activeView !== 'menu' || state.searchQuery.trim()) return;
          if (Date.now() < spyPausedUntil) return;
          const sections = [...document.querySelectorAll('[data-category-section]')];
          if (sections.length === 0) return;
          // At the very top, "All" is active; at the very bottom, the last
          // section is active even if its heading never crossed the line
          // (short last section). Otherwise the active section is the last
          // one whose heading has passed under the sticky header + strip
          // (bottom edge ~202px, so the line sits just below it at 240).
          let current = 'All';
          if (window.scrollY < 10) {
            current = 'All';
          } else if (
            window.innerHeight + window.scrollY >=
            document.documentElement.scrollHeight - 8
          ) {
            current = sections[sections.length - 1].dataset.categorySection;
          } else {
            const line = 240;
            sections.forEach((sec) => {
              if (sec.getBoundingClientRect().top <= line) {
                current = sec.dataset.categorySection;
              }
            });
          }
          if (current !== state.activeCategory) {
            state.activeCategory = current;
            updateCategoryChips();
            // Keep the active chip visible in the strip as you scroll.
            const activeBtn = document.querySelector(
              `#category-strip [data-category="${window.CSS && CSS.escape ? CSS.escape(current) : current}"]`
            );
            if (activeBtn && typeof activeBtn.scrollIntoView === 'function') {
              activeBtn.scrollIntoView({ behavior: 'smooth', inline: 'nearest', block: 'nearest' });
            }
          }
        });
      },
      { passive: true }
    );

    // Category strip chevrons + mouse drag-to-scroll (touch already
    // scrolls natively). The strip holds more chips than fit on screen,
    // so the overflow has to be discoverable without swiping.
    const strip = document.getElementById('category-strip');
    const stripPrev = document.getElementById('strip-prev');
    const stripNext = document.getElementById('strip-next');
    if (strip && stripPrev && stripNext) {
      stripPrev.addEventListener('click', () => {
        if (typeof strip.scrollBy === 'function') {
          strip.scrollBy({ left: -strip.clientWidth * 0.7, behavior: 'smooth' });
        }
      });
      stripNext.addEventListener('click', () => {
        if (typeof strip.scrollBy === 'function') {
          strip.scrollBy({ left: strip.clientWidth * 0.7, behavior: 'smooth' });
        }
      });
      strip.addEventListener('scroll', updateStripNav, { passive: true });
      window.addEventListener('resize', updateStripNav);
      updateStripNav();

      let stripDragging = false;
      let stripDragStartX = 0;
      let stripDragStartLeft = 0;
      strip.addEventListener('pointerdown', (e) => {
        if (e.pointerType !== 'mouse') return;
        stripDragging = true;
        stripDragged = false;
        stripDragStartX = e.clientX;
        stripDragStartLeft = strip.scrollLeft;
      });
      strip.addEventListener('pointermove', (e) => {
        if (!stripDragging) return;
        const dx = e.clientX - stripDragStartX;
        if (Math.abs(dx) > 6) stripDragged = true;
        if (stripDragged) strip.scrollLeft = stripDragStartLeft - dx;
      });
      const endStripDrag = () => {
        stripDragging = false;
      };
      strip.addEventListener('pointerup', endStripDrag);
      strip.addEventListener('pointerleave', endStripDrag);
    }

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
