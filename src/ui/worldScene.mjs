/**
 * Интерактивная векторная 2.5D-сцена торгового квартала.
 * Отображает этап развития, открытые точки, реальную заполненность полок,
 * покупателей, поставки и последние события на улице.
 */

import { STAGES, STORES, getProductById, getUnlockedProducts } from '../engine/catalog.mjs';

function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function getSkyPalette(timeLabel) {
  if (timeLabel === '08:00' || timeLabel === '09:00') {
    return { top: '#dbeafe', bottom: '#fef3c7', sunColor: '#f59e0b', sunY: 54, isEvening: false };
  }
  if (timeLabel === '12:30') {
    return { top: '#bae6fd', bottom: '#eff6ff', sunColor: '#facc15', sunY: 34, isEvening: false };
  }
  if (timeLabel === '16:00') {
    return { top: '#fed7aa', bottom: '#fef9c3', sunColor: '#fb923c', sunY: 58, isEvening: false };
  }
  return { top: '#1e293b', bottom: '#475569', sunColor: '#fde68a', sunY: 44, isEvening: true };
}

function getStoreHealth(store, unlockedProducts) {
  let totalStock = 0;
  let zeroCount = 0;
  let lowCount = 0;
  let maxCapacity = 0;
  for (const product of unlockedProducts) {
    const qty = store.inventory[product.id] || 0;
    totalStock += qty;
    maxCapacity += product.shelfCapacity;
    if (qty === 0) zeroCount += 1;
    else if (qty <= 6) lowCount += 1;
  }
  const fillRatio = maxCapacity > 0 ? Math.min(1, totalStock / (maxCapacity * 0.65)) : 0;
  return { totalStock, zeroCount, lowCount, fillRatio };
}

function renderShelfDots(x, y, width, fillRatio, hasZero) {
  const slots = 5;
  const filled = Math.max(0, Math.min(slots, Math.round(fillRatio * slots)));
  const slotW = (width - (slots - 1) * 4) / slots;
  const colors = ['#f59e0b', '#10b981', '#0ea5e9', '#ef4444', '#8b5cf6'];
  let out = '';
  for (let i = 0; i < slots; i += 1) {
    const sx = x + i * (slotW + 4);
    const active = i < filled;
    out += `<rect x="${sx.toFixed(1)}" y="${y}" width="${slotW.toFixed(1)}" height="12" rx="3" fill="${
      active ? colors[i % colors.length] : '#cbd5e1'
    }" opacity="${active ? '0.95' : '0.4'}" />`;
  }
  if (hasZero) {
    out += `<circle cx="${x + width - 3}" cy="${y - 5}" r="5" fill="#dc2626" />`;
    out += `<text x="${x + width - 3}" y="${y - 2}" text-anchor="middle" font-size="8" font-weight="700" fill="#ffffff">!</text>`;
  }
  return out;
}

function renderShoppers(state, unlockedStores) {
  const anim = state.lastAnimation;
  const isSale = anim && (anim.kind === 'sale' || anim.kind === 'wave');
  const isStockout = anim && anim.kind === 'stockout';
  const isSupply = anim && anim.kind === 'supply';

  const anchorXByStore = {
    'store-kiosk': 170,
    'store-shop': 470,
    'store-supermarket': 790,
  };

  let svg = '';
  unlockedStores.forEach((store, idx) => {
    const baseX = anchorXByStore[store.id] || 170 + idx * 300;
    const customerPositions = [baseX - 48, baseX + 52];
    customerPositions.forEach((cx, cIdx) => {
      const shirt = cIdx === 0 ? '#2563eb' : '#0f766e';
      const delay = (idx * 0.4 + cIdx * 0.35).toFixed(2);
      svg += `
        <g class="scene-shopper" style="animation-delay:${delay}s">
          <ellipse cx="${cx}" cy="240" rx="10" ry="3.5" fill="rgba(15,23,42,0.18)" />
          <circle cx="${cx}" cy="212" r="6.5" fill="#fde68a" stroke="#1e293b" stroke-width="1.4" />
          <path d="M ${cx - 7} 220 Q ${cx} 217 ${cx + 7} 220 L ${cx + 9} 238 L ${cx - 9} 238 Z" fill="${shirt}" stroke="#1e293b" stroke-width="1.3" />
        </g>
      `;
    });

    if (isSale && (anim.storeId === store.id || !anim.storeId)) {
      const bubbleText =
        anim.kind === 'sale'
          ? `+${anim.cashDelta} ₽`
          : `+${anim.revenue || 0} ₽ (${anim.unitsSold || 0} шт.)`;
      svg += `
        <g class="scene-bubble">
          <rect x="${baseX - 60}" y="14" width="120" height="22" rx="11" fill="#059669" />
          <text x="${baseX}" y="29" text-anchor="middle" font-size="10.5" font-weight="700" fill="#ffffff">${escapeHtml(bubbleText)}</text>
        </g>
      `;
    } else if (isStockout) {
      svg += `
        <g class="scene-bubble">
          <rect x="${baseX - 56}" y="14" width="112" height="22" rx="11" fill="#dc2626" />
          <text x="${baseX}" y="29" text-anchor="middle" font-size="10.5" font-weight="700" fill="#ffffff">Пустая полка!</text>
        </g>
      `;
    }

    if (isSupply && anim.storeId === store.id) {
      const vx = baseX + 66;
      svg += `
        <g class="scene-van">
          <rect x="${vx}" y="212" width="54" height="26" rx="5" fill="#f59e0b" stroke="#78350f" stroke-width="1.6" />
          <rect x="${vx + 38}" y="217" width="14" height="12" rx="2" fill="#e0f2fe" />
          <circle cx="${vx + 12}" cy="240" r="6" fill="#1e293b" />
          <circle cx="${vx + 42}" cy="240" r="6" fill="#1e293b" />
          <rect x="${vx - 4}" y="188" width="66" height="20" rx="9" fill="#0f766e" />
          <text x="${vx + 29}" y="202" text-anchor="middle" font-size="10" font-weight="700" fill="#ffffff">+${anim.qty} шт.</text>
        </g>
      `;
    }
  });

  return svg;
}

export function renderWorldScene(state) {
  const sky = getSkyPalette(state.timeLabel);
  const unlockedProducts = getUnlockedProducts(state.stage);
  const openMap = new Map(state.stores.map((s) => [s.id, s]));
  const activeStore =
    state.stores.find((s) => s.id === state.activeStoreId) || state.stores[0];
  const stageMeta = STAGES[state.stage];

  const kiosk = openMap.get('store-kiosk');
  const shop = openMap.get('store-shop');
  const supermarket = openMap.get('store-supermarket');

  const kioskHealth = kiosk ? getStoreHealth(kiosk, unlockedProducts) : null;
  const shopHealth = shop ? getStoreHealth(shop, unlockedProducts) : null;
  const superHealth = supermarket ? getStoreHealth(supermarket, unlockedProducts) : null;

  const isSelected = (id) => state.activeStoreId === id;

  const activeShelfPreview = unlockedProducts
    .slice(0, 10)
    .map((product) => {
      const qty = activeStore.inventory[product.id] || 0;
      const pct = Math.min(100, Math.round((qty / product.shelfCapacity) * 100));
      const statusCls = qty === 0 ? 'empty' : qty <= 6 ? 'low' : 'ok';
      return `
        <div class="shelf-chip shelf-${statusCls}" title="${escapeHtml(product.name)}: ${qty} шт.">
          <span class="shelf-chip-top">
            <span>${product.icon} ${escapeHtml(product.name)}</span>
            <strong>${qty} шт.</strong>
          </span>
          <span class="shelf-bar"><span style="width:${pct}%"></span></span>
        </div>
      `;
    })
    .join('');

  const eventLines = state.recentEvents
    .slice(0, 4)
    .map(
      (evt) => `
      <li class="street-event street-event-${escapeHtml(evt.kind)}">
        <span class="street-event-time">Д${evt.day} ${escapeHtml(evt.timeLabel)}</span>
        <span>${escapeHtml(evt.text)}</span>
      </li>
    `
    )
    .join('');

  return `
    <section class="world-panel card" aria-label="Сцена торгового квартала">
      <div class="world-panel-head">
        <div>
          <span class="eyebrow">Торговый квартал • ${escapeHtml(stageMeta.name)}</span>
          <h2>${escapeHtml(stageMeta.subtitle)}</h2>
          <p class="muted-text">${escapeHtml(stageMeta.description)} Нажмите на открытую точку в квартале, чтобы переключиться на её витрину.</p>
        </div>
        <div class="world-legend">
          <span class="legend-dot"><i style="background:#059669"></i> Полки полны</span>
          <span class="legend-dot"><i style="background:#d97706"></i> Мало товара</span>
          <span class="legend-dot"><i style="background:#dc2626"></i> Дефицит (0 шт.)</span>
        </div>
      </div>

      <div class="world-stage-grid">
        <div class="street-canvas-wrap">
          <svg viewBox="0 0 960 270" class="street-svg" role="img" aria-label="Иллюстрация торгового квартала: ларёк, магазин и супермаркет">
            <defs>
              <linearGradient id="skyGrad" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stop-color="${sky.top}" />
                <stop offset="100%" stop-color="${sky.bottom}" />
              </linearGradient>
              <linearGradient id="roadGrad" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stop-color="#334155" />
                <stop offset="100%" stop-color="#1e293b" />
              </linearGradient>
            </defs>

            <rect x="0" y="0" width="960" height="270" rx="14" fill="url(#skyGrad)" />
            <circle cx="88" cy="${sky.sunY}" r="22" fill="${sky.sunColor}" opacity="0.92" />
            <ellipse cx="260" cy="48" rx="44" ry="14" fill="#ffffff" opacity="${sky.isEvening ? '0.18' : '0.78'}" />
            <ellipse cx="640" cy="38" rx="56" ry="15" fill="#ffffff" opacity="${sky.isEvening ? '0.18' : '0.72'}" />

            <!-- Деревья и тротуар -->
            <rect x="0" y="214" width="960" height="28" fill="#cbd5e1" />
            <rect x="0" y="242" width="960" height="28" fill="url(#roadGrad)" />
            <line x1="20" y1="256" x2="940" y2="256" stroke="#f8fafc" stroke-width="2" stroke-dasharray="18 14" opacity="0.55" />

            <!-- Фонари и зелень -->
            <rect x="44" y="160" width="6" height="54" fill="#64748b" />
            <circle cx="47" cy="156" r="18" fill="#16a34a" opacity="0.88" />
            <rect x="316" y="152" width="6" height="62" fill="#64748b" />
            <circle cx="319" cy="146" r="21" fill="#15803d" opacity="0.86" />
            <rect x="616" y="154" width="6" height="60" fill="#64748b" />
            <circle cx="619" cy="148" r="19" fill="#16a34a" opacity="0.84" />

            <!-- 1. ЛАРЁК «У ОСТАНОВКИ» -->
            <g class="building-hit ${isSelected('store-kiosk') ? 'is-selected' : ''}" data-select-store="store-kiosk" style="cursor:pointer">
              <rect x="82" y="114" width="176" height="100" rx="8" fill="#fff7ed" stroke="${isSelected('store-kiosk') ? '#d97706' : '#9a3412'}" stroke-width="${isSelected('store-kiosk') ? '3.5' : '2'}" />
              <path d="M 74 114 L 266 114 L 256 90 L 84 90 Z" fill="#ea580c" stroke="#9a3412" stroke-width="2" />
              <rect x="96" y="128" width="148" height="44" rx="5" fill="${sky.isEvening ? '#fef08a' : '#e0f2fe'}" stroke="#94a3b8" stroke-width="1.5" />
              ${renderShelfDots(106, 148, 128, kioskHealth.fillRatio, kioskHealth.zeroCount > 0)}
              <rect x="128" y="76" width="84" height="18" rx="6" fill="#7c2d12" />
              <text x="170" y="89" text-anchor="middle" font-size="10" font-weight="700" fill="#fef3c7">ЛАРЁК</text>
              <text x="170" y="190" text-anchor="middle" font-size="10.5" font-weight="700" fill="#7c2d12">«У остановки» (${kioskHealth.totalStock} шт.)</text>
            </g>

            <!-- 2. МАГАЗИН «У ДОМА» -->
            ${
              shop
                ? `
                <g class="building-hit ${isSelected('store-shop') ? 'is-selected' : ''}" data-select-store="store-shop" style="cursor:pointer">
                  <rect x="356" y="92" width="228" height="122" rx="8" fill="#ecfdf5" stroke="${isSelected('store-shop') ? '#0f766e' : '#115e59'}" stroke-width="${isSelected('store-shop') ? '3.5' : '2'}" />
                  <rect x="350" y="80" width="240" height="18" rx="5" fill="#0f766e" />
                  <rect x="372" y="112" width="128" height="58" rx="5" fill="${sky.isEvening ? '#fef08a' : '#e0f2fe'}" stroke="#64748b" stroke-width="1.5" />
                  ${renderShelfDots(382, 142, 108, shopHealth.fillRatio, shopHealth.zeroCount > 0)}
                  <rect x="514" y="126" width="52" height="88" rx="4" fill="#99f6e4" stroke="#0f766e" stroke-width="1.5" />
                  <rect x="404" y="66" width="132" height="20" rx="6" fill="#134e4a" />
                  <text x="470" y="80" text-anchor="middle" font-size="10" font-weight="700" fill="#ffffff">МАГАЗИН «У ДОМА»</text>
                  <text x="436" y="188" text-anchor="middle" font-size="10.5" font-weight="700" fill="#115e59">Запас: ${shopHealth.totalStock} шт.</text>
                </g>
              `
                : `
                <g opacity="0.86">
                  <rect x="356" y="116" width="228" height="98" rx="8" fill="#e2e8f0" stroke="#64748b" stroke-width="2" stroke-dasharray="6 4" />
                  <text x="470" y="156" text-anchor="middle" font-size="12" font-weight="700" fill="#334155">Магазин «У дома»</text>
                  <text x="470" y="176" text-anchor="middle" font-size="11" fill="#475569">Откроется на 2-м этапе</text>
                </g>
              `
            }

            <!-- 3. СУПЕРМАРКЕТ «СЕТЬ ПЛЮС» -->
            ${
              supermarket
                ? `
                <g class="building-hit ${isSelected('store-supermarket') ? 'is-selected' : ''}" data-select-store="store-supermarket" style="cursor:pointer">
                  <rect x="650" y="72" width="276" height="142" rx="10" fill="#eff6ff" stroke="${isSelected('store-supermarket') ? '#2563eb' : '#1e40af'}" stroke-width="${isSelected('store-supermarket') ? '3.5' : '2'}" />
                  <rect x="644" y="60" width="288" height="20" rx="5" fill="#1d4ed8" />
                  <rect x="668" y="96" width="174" height="70" rx="6" fill="${sky.isEvening ? '#fef08a' : '#dbeafe'}" stroke="#64748b" stroke-width="1.5" />
                  ${renderShelfDots(680, 130, 150, superHealth.fillRatio, superHealth.zeroCount > 0)}
                  <rect x="854" y="120" width="54" height="94" rx="4" fill="#bfdbfe" stroke="#1d4ed8" stroke-width="1.5" />
                  <rect x="698" y="44" width="180" height="22" rx="6" fill="#1e3a8a" />
                  <text x="788" y="59" text-anchor="middle" font-size="10" font-weight="700" fill="#ffffff">СУПЕРМАРКЕТ «СЕТЬ ПЛЮС»</text>
                  <text x="756" y="186" text-anchor="middle" font-size="10.5" font-weight="700" fill="#1e3a8a">Флагман • ${superHealth.totalStock} шт.</text>
                </g>
              `
                : `
                <g opacity="0.84">
                  <rect x="650" y="102" width="276" height="112" rx="10" fill="#e2e8f0" stroke="#64748b" stroke-width="2" stroke-dasharray="6 4" />
                  <text x="788" y="150" text-anchor="middle" font-size="12" font-weight="700" fill="#334155">Супермаркет «Сеть Плюс»</text>
                  <text x="788" y="170" text-anchor="middle" font-size="11" fill="#475569">Откроется на 3-м этапе «Торговая сеть»</text>
                </g>
              `
            }

            ${renderShoppers(state, state.stores)}
          </svg>
        </div>

        <div class="world-side">
          <div class="world-side-block">
            <div class="world-side-title">
              <strong>Полки: ${escapeHtml(activeStore.name)}</strong>
              <span class="pill-neutral">Аренда ${activeStore.dailyRent} ₽/день</span>
            </div>
            <div class="shelf-grid">${activeShelfPreview}</div>
          </div>

          <div class="world-side-block">
            <div class="world-side-title">
              <strong>Лента квартала</strong>
            </div>
            <ul class="street-events-list">${eventLines}</ul>
          </div>
        </div>
      </div>
    </section>
  `;
}
