/**
 * Клиентский контроллер игры «От ларька до торговой сети».
 */

import {
  PRODUCTS,
  STAGES,
  STAGE_ORDER,
  STORES,
  getProductById,
  getUnitSupplyCost,
  getUnlockedProducts,
  isUnlockedAtStage,
} from './engine/catalog.mjs';
import { getDemandForecast } from './engine/adaptation.mjs';
import {
  OPERATION_SOURCE_LABELS,
  OPERATION_TYPE_LABELS,
  filterOperations,
  reconcileLedger,
  summarizeOperations,
} from './engine/ledger.mjs';
import {
  deleteAutomationRule,
  evaluateAutomationRules,
  getProgressionStatus,
  resetAdaptationOnly,
  sellProduct,
  setActiveStore,
  setRetailPrice,
  simulateCustomerWave,
  simulateDays,
  supplyProduct,
  toggleAutomationRule,
  transferStock,
  upgradeBusinessStage,
  upsertAutomationRule,
  withdrawOwnerCash,
} from './engine/simulation.mjs';
import {
  loadSavedState,
  resetSavedProgress,
  saveGameState,
  serializeState,
} from './engine/storage.mjs';
import { renderWorldScene } from './ui/worldScene.mjs';

function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtRub(value) {
  return `${Math.trunc(value).toLocaleString('ru-RU')} ₽`;
}

function fmtSignedRub(value) {
  const num = Math.trunc(value);
  if (num > 0) return `+${num.toLocaleString('ru-RU')} ₽`;
  if (num < 0) return `−${Math.abs(num).toLocaleString('ru-RU')} ₽`;
  return '0 ₽';
}

const ui = {
  state: loadSavedState(),
  activeTab: 'inventory',
  feedback: {
    kind: 'info',
    text: 'Готово к работе. Примите поставку, проведите продажу, настройте автозаказ или запустите поток покупателей.',
  },
  showResetModal: false,
  lastSavedText: 'Сохранено автоматически',
  inventoryFilter: {
    storeId: 'active',
    query: '',
    stockStatus: 'all',
    trend: 'all',
  },
  ledgerFilter: {
    storeId: 'all',
    type: 'all',
    source: 'all',
    productId: 'all',
    dayFrom: '',
    dayTo: '',
    query: '',
    page: 1,
    pageSize: 25,
  },
  simDaysInput: 7,
  simTrafficMode: 'normal',
  withdrawInput: 1000,
  ruleForm: {
    name: '',
    storeId: 'store-kiosk',
    productId: 'coffee',
    threshold: 10,
    orderQty: 20,
    minCashReserve: 500,
    allowPartialOnLowCash: false,
  },
  transferForm: {
    fromStoreId: 'store-supermarket',
    toStoreId: 'store-kiosk',
    productId: 'coffee',
    qty: 5,
  },
  causalityCheck: null,
};

function commitState(nextState, feedbackKind, feedbackText) {
  ui.state = nextState;
  saveGameState(ui.state);
  ui.lastSavedText = `Сохранено (День ${ui.state.day}, операций: ${ui.state.ledger.length})`;
  if (feedbackText) {
    ui.feedback = { kind: feedbackKind || 'info', text: feedbackText };
  }
  render();
}

function renderTopbar(state, progress) {
  const stageMeta = STAGES[state.stage];
  const discountTag =
    stageMeta.wholesaleDiscountRate > 0 ? ' • Опт −10%' : '';
  return `
    <header class="card topbar">
      <div class="topbar-brand">
        <h1>От ларька до торговой сети</h1>
        <div class="topbar-meta">
          <span class="badge-stage" data-testid="stage-badge">Этап ${stageMeta.order}/3: ${escapeHtml(stageMeta.name)}${discountTag}</span>
          <span class="badge-day" data-testid="day-clock">День ${state.day} • ${escapeHtml(state.timeLabel)}</span>
          <span class="badge-save" data-testid="save-status">${escapeHtml(ui.lastSavedText)}</span>
        </div>
      </div>

      <div class="topbar-actions">
        ${
          progress.nextStage
            ? `<button class="btn ${progress.canUpgrade ? 'btn-primary' : 'btn-ghost-light'}" data-action="go-tab" data-tab="progression" data-testid="topbar-upgrade-hint">
                ${progress.canUpgrade ? `Открыть: ${escapeHtml(progress.nextStage.name)}!` : `Цель: ${escapeHtml(progress.nextStage.name)}`}
              </button>`
            : '<span class="pill-good">Максимальный этап достигнут</span>'
        }
        <button class="btn btn-ghost-light" data-action="export-json" data-testid="export-json-btn">Экспорт JSON</button>
        <button class="btn btn-ghost-light" data-action="open-reset-modal" data-testid="new-game-btn">Новая игра</button>
      </div>
    </header>
  `;
}

function renderKpiHud(state, recon) {
  const totalStock = state.stores.reduce(
    (sum, s) => sum + Object.values(s.inventory).reduce((a, b) => a + b, 0),
    0
  );
  const unlocked = getUnlockedProducts(state.stage);
  let zeroPositions = 0;
  let lowPositions = 0;
  for (const store of state.stores) {
    for (const p of unlocked) {
      const q = store.inventory[p.id] || 0;
      if (q === 0) zeroPositions += 1;
      else if (q <= 6) lowPositions += 1;
    }
  }

  return `
    <section class="kpi-grid" aria-label="Ключевые показатели бизнеса">
      <div class="kpi-card kpi-card-cash">
        <span class="kpi-label">Деньги бизнеса (касса)</span>
        <strong class="kpi-value" data-testid="kpi-business-cash">${fmtRub(state.businessCash)}</strong>
        <span class="kpi-sub">Оборотные средства точек${state.rentArrears > 0 ? ` • Долг аренды: ${fmtRub(state.rentArrears)}` : ''}</span>
      </div>

      <div class="kpi-card kpi-card-owner">
        <span class="kpi-label">Забрал игрок (себе)</span>
        <strong class="kpi-value" data-testid="kpi-owner-cash">${fmtRub(state.ownerCash)}</strong>
        <div class="owner-withdraw-row">
          <input type="number" min="1" step="100" id="withdraw-amount-input" data-testid="withdraw-amount-input" value="${ui.withdrawInput}" aria-label="Сумма вывода игроку" />
          <button class="btn btn-sm btn-plum" data-action="withdraw-owner" data-testid="withdraw-owner-btn">Забрать</button>
        </div>
        <span class="kpi-sub">Отдельно от кассы и расходов</span>
      </div>

      <div class="kpi-card kpi-card-rev">
        <span class="kpi-label">Выручка</span>
        <strong class="kpi-value" data-testid="kpi-revenue">${fmtRub(recon.revenue)}</strong>
        <span class="kpi-sub">Чеков: ${recon.salesCount} • Продано: ${recon.unitsSold} шт.</span>
      </div>

      <div class="kpi-card kpi-card-exp">
        <span class="kpi-label">Расходы бизнеса</span>
        <strong class="kpi-value" data-testid="kpi-expenses">${fmtRub(recon.businessExpenses)}</strong>
        <span class="kpi-sub">Закуп ${fmtRub(recon.supplyCost)} • Аренда ${fmtRub(recon.operatingExpense)}${recon.expansionCost > 0 ? ` • Рост ${fmtRub(recon.expansionCost)}` : ''}</span>
      </div>

      <div class="kpi-card kpi-card-net">
        <span class="kpi-label">Результат периода</span>
        <strong class="kpi-value" data-testid="kpi-net-result">${fmtSignedRub(recon.netOperatingResult)}</strong>
        <span class="kpi-sub">Выручка − Расходы бизнеса</span>
      </div>

      <div class="kpi-card kpi-card-stock">
        <span class="kpi-label">Остатки на полках</span>
        <strong class="kpi-value" data-testid="kpi-total-stock">${totalStock} шт.</strong>
        <span class="kpi-sub">${state.stores.length} точ. • Пустых: ${zeroPositions}, мало: ${lowPositions}</span>
      </div>
    </section>
  `;
}

function renderControlsBar(state) {
  const storePills = state.stores
    .map(
      (s) => `
      <button class="btn btn-sm btn-chip ${state.activeStoreId === s.id ? 'is-active' : ''}" data-action="select-store" data-store-id="${s.id}" data-testid="select-store-${s.id}">
        ${escapeHtml(s.shortName)}
      </button>
    `
    )
    .join('');

  return `
    <section class="card control-bar" aria-label="Управление сменой и потоком операций">
      <div class="control-group">
        <span class="kpi-label">Активная точка:</span>
        <div class="store-switcher">${storePills}</div>
      </div>

      <div class="control-group">
        <button class="btn btn-primary" data-action="sim-wave" data-testid="sim-wave-btn">Волна покупателей</button>
        <button class="btn btn-teal" data-action="sim-days" data-days="1" data-testid="sim-1day-btn">Прожить 1 день</button>
        <button class="btn" data-action="sim-days" data-days="3" data-testid="sim-3days-btn">+3 дня</button>
        <button class="btn" data-action="sim-days" data-days="7" data-testid="sim-7days-btn">+7 дней</button>
        <select class="input-compact" id="sim-traffic-select" data-testid="sim-traffic-select" aria-label="Интенсивность потока">
          <option value="quiet" ${ui.simTrafficMode === 'quiet' ? 'selected' : ''}>Спокойный поток</option>
          <option value="normal" ${ui.simTrafficMode === 'normal' ? 'selected' : ''}>Обычный поток</option>
          <option value="rush" ${ui.simTrafficMode === 'rush' ? 'selected' : ''}>Час пик (+40%)</option>
        </select>
        <input type="number" min="1" max="30" class="qty-input" id="sim-days-input" data-testid="sim-days-input" value="${ui.simDaysInput}" aria-label="Дней для потока" />
        <button class="btn" data-action="sim-custom-days" data-testid="sim-custom-btn">Запустить поток</button>
      </div>
    </section>
  `;
}

function renderTabsNav(state) {
  const activeCount = state.automationRules.filter((r) => r.enabled).length;
  const tabs = [
    { id: 'inventory', label: 'Витрина и склад', count: `${getUnlockedProducts(state.stage).length} поз.` },
    { id: 'ledger', label: 'Журнал и сверка', count: `${state.ledger.length}` },
    { id: 'automation', label: 'Автоматизация', count: `${activeCount} вкл.` },
    { id: 'adaptation', label: 'Адаптация спроса', count: `сбросов: ${state.adaptation.resetCount}` },
    { id: 'progression', label: 'Развитие сети', count: `${STAGES[state.stage].order}/3` },
  ];

  return `
    <nav class="tabs-nav" aria-label="Разделы управления">
      ${tabs
        .map(
          (t) => `
          <button
            class="tab-btn ${ui.activeTab === t.id ? 'is-active' : ''}"
            data-action="go-tab"
            data-tab="${t.id}"
            data-testid="tab-${t.id}"
          >
            <span>${escapeHtml(t.label)}</span>
            <span class="tab-count">${escapeHtml(t.count)}</span>
          </button>
        `
        )
        .join('')}
    </nav>
  `;
}

function renderInventoryTab(state) {
  const stageMeta = STAGES[state.stage];
  const unlockedProducts = getUnlockedProducts(state.stage);
  const f = ui.inventoryFilter;

  const targetStores =
    f.storeId === 'all'
      ? state.stores
      : f.storeId === 'active'
        ? state.stores.filter((s) => s.id === state.activeStoreId)
        : state.stores.filter((s) => s.id === f.storeId);

  const q = f.query.trim().toLowerCase();
  const rows = [];

  for (const store of targetStores) {
    for (const product of unlockedProducts) {
      const stock = store.inventory[product.id] || 0;
      const adp = state.adaptation.byStoreProduct[store.id]?.[product.id];
      const mult = adp?.demandMultiplier ?? 1.0;

      if (q && !`${product.name} ${product.category} ${store.shortName}`.toLowerCase().includes(q)) {
        continue;
      }
      if (f.stockStatus === 'in_stock' && stock <= 0) continue;
      if (f.stockStatus === 'low' && (stock === 0 || stock > 8)) continue;
      if (f.stockStatus === 'zero' && stock !== 0) continue;
      if (f.trend === 'up' && mult <= 1.05) continue;
      if (f.trend === 'down' && mult >= 0.95) continue;

      rows.push({ store, product, stock, mult });
    }
  }

  const rowsHtml = rows
    .map(({ store, product, stock, mult }) => {
      const unitCost = getUnitSupplyCost(product, state.stage);
      const retailPrice = store.prices[product.id] ?? product.defaultPrice;
      const margin = retailPrice - unitCost;
      const stockClass = stock === 0 ? 'pill-bad' : stock <= 6 ? 'pill-warn' : 'pill-good';
      const stockText = stock === 0 ? '0 шт. (пусто)' : `${stock} шт.`;
      const trendClass = mult > 1.05 ? 'pill-good' : mult < 0.95 ? 'pill-bad' : 'pill-neutral';

      return `
        <tr data-testid="inv-row-${store.id}-${product.id}">
          <td data-label="Товар">
            <strong>${product.icon} ${escapeHtml(product.name)}</strong>
            <div class="muted-text">${escapeHtml(product.category)}</div>
          </td>
          <td data-label="Точка">${escapeHtml(store.shortName)}</td>
          <td data-label="Остаток"><span class="${stockClass}" data-testid="stock-${store.id}-${product.id}">${stockText}</span></td>
          <td data-label="Закуп">
            <strong>${unitCost} ₽</strong>
            ${stageMeta.wholesaleDiscountRate > 0 ? '<span class="pill-good">опт −10%</span>' : ''}
          </td>
          <td data-label="Розница">
            ${
              stageMeta.allowsPriceEditing
                ? `<div class="inline-action-group">
                    <input type="number" min="${product.minPrice}" max="${product.maxPrice}" class="qty-input" data-price-input="${store.id}:${product.id}" value="${retailPrice}" />
                    <button class="btn btn-sm" data-action="save-price" data-store-id="${store.id}" data-product-id="${product.id}">Цена</button>
                  </div>`
                : `<span><strong>${retailPrice} ₽</strong> <span class="muted-text">(маржа +${margin} ₽)</span></span>`
            }
          </td>
          <td data-label="Спрос"><span class="${trendClass}">${mult.toFixed(2)}×</span></td>
          <td data-label="Действия">
            <div class="inline-action-group">
              <input type="number" min="1" value="10" class="qty-input" data-qty-input="${store.id}:${product.id}" data-testid="qty-${store.id}-${product.id}" />
              <button class="btn btn-sm btn-teal" data-action="supply" data-store-id="${store.id}" data-product-id="${product.id}" data-testid="supply-btn-${store.id}-${product.id}">Закупить</button>
              <button class="btn btn-sm btn-primary" data-action="sell" data-store-id="${store.id}" data-product-id="${product.id}" data-testid="sell-btn-${store.id}-${product.id}">Продать</button>
            </div>
          </td>
        </tr>
      `;
    })
    .join('');

  const transferPanel = stageMeta.allowsNetworkTransfer
    ? `
      <div class="card" style="margin-top:14px;background:var(--surface-alt);">
        <div class="section-head">
          <div>
            <h3>Межмагазинная логистика (Торговая сеть)</h3>
            <p class="muted-text">Перебрасывайте товары между открытыми точками без трат из кассы. Каждая переброска отражается парными записями в журнале.</p>
          </div>
        </div>
        <div class="filters-bar">
          <div class="field">
            <label>Откуда списать</label>
            <select class="input-compact" id="transfer-from" data-testid="transfer-from">
              ${state.stores
                .map(
                  (s) =>
                    `<option value="${s.id}" ${ui.transferForm.fromStoreId === s.id ? 'selected' : ''}>${escapeHtml(s.shortName)}</option>`
                )
                .join('')}
            </select>
          </div>
          <div class="field">
            <label>Куда доставить</label>
            <select class="input-compact" id="transfer-to" data-testid="transfer-to">
              ${state.stores
                .map(
                  (s) =>
                    `<option value="${s.id}" ${ui.transferForm.toStoreId === s.id ? 'selected' : ''}>${escapeHtml(s.shortName)}</option>`
                )
                .join('')}
            </select>
          </div>
          <div class="field">
            <label>Товар</label>
            <select class="input-compact" id="transfer-product" data-testid="transfer-product">
              ${unlockedProducts
                .map(
                  (p) =>
                    `<option value="${p.id}" ${ui.transferForm.productId === p.id ? 'selected' : ''}>${escapeHtml(p.name)}</option>`
                )
                .join('')}
            </select>
          </div>
          <div class="field">
            <label>Количество (шт.)</label>
            <input type="number" min="1" class="input-compact" id="transfer-qty" data-testid="transfer-qty" value="${ui.transferForm.qty}" />
          </div>
          <div class="field" style="justify-content:flex-end;">
            <button class="btn btn-teal" data-action="transfer-stock" data-testid="transfer-submit-btn">Перебросить партию</button>
          </div>
        </div>
      </div>
    `
    : '';

  return `
    <section class="card" aria-label="Витрина, закупки и продажи">
      <div class="section-head">
        <div>
          <h2>Витрина, цены и складские остатки</h2>
          <p class="muted-text">Поставка увеличивает запас и уменьшает кассу бизнеса. Продажа списывает полку и пополняет кассу. Попытка продать отсутствующий товар или закупить без денег объясняется без порчи учёта.</p>
        </div>
      </div>

      <div class="filters-bar">
        <input type="search" class="input-compact" id="inv-search" data-testid="inv-search" placeholder="Поиск товара или точки..." value="${escapeHtml(f.query)}" />
        <select class="input-compact" id="inv-store-filter" data-testid="inv-store-filter">
          <option value="active" ${f.storeId === 'active' ? 'selected' : ''}>Активная точка</option>
          <option value="all" ${f.storeId === 'all' ? 'selected' : ''}>Все открытые точки (${state.stores.length})</option>
          ${state.stores
            .map(
              (s) =>
                `<option value="${s.id}" ${f.storeId === s.id ? 'selected' : ''}>${escapeHtml(s.name)}</option>`
            )
            .join('')}
        </select>
        <select class="input-compact" id="inv-stock-filter" data-testid="inv-stock-filter">
          <option value="all" ${f.stockStatus === 'all' ? 'selected' : ''}>Все остатки</option>
          <option value="in_stock" ${f.stockStatus === 'in_stock' ? 'selected' : ''}>В наличии (&gt; 0)</option>
          <option value="low" ${f.stockStatus === 'low' ? 'selected' : ''}>Мало товара (1–8)</option>
          <option value="zero" ${f.stockStatus === 'zero' ? 'selected' : ''}>Пустые полки (0 шт.)</option>
        </select>
        <select class="input-compact" id="inv-trend-filter" data-testid="inv-trend-filter">
          <option value="all" ${f.trend === 'all' ? 'selected' : ''}>Любой спрос</option>
          <option value="up" ${f.trend === 'up' ? 'selected' : ''}>Растущий спрос (&gt;1.05×)</option>
          <option value="down" ${f.trend === 'down' ? 'selected' : ''}>Падающий спрос (&lt;0.95×)</option>
        </select>
      </div>

      <div class="table-scroll">
        <table class="responsive-table">
          <thead>
            <tr>
              <th>Товар</th>
              <th>Точка</th>
              <th>Остаток</th>
              <th>Закуп</th>
              <th>Розница</th>
              <th>Спрос (адапт.)</th>
              <th>Операции с партией</th>
            </tr>
          </thead>
          <tbody>
            ${
              rowsHtml ||
              '<tr><td colspan="7" class="muted-text">По выбранным фильтрам товары не найдены.</td></tr>'
            }
          </tbody>
        </table>
      </div>

      ${transferPanel}
    </section>
  `;
}

function renderLedgerTab(state, recon) {
  const lf = ui.ledgerFilter;
  const filtered = filterOperations(state.ledger, {
    storeId: lf.storeId,
    type: lf.type,
    source: lf.source,
    productId: lf.productId,
    dayFrom: lf.dayFrom,
    dayTo: lf.dayTo,
    query: lf.query,
  });

  // Сортируем от свежих к ранним для удобства просмотра
  const sorted = [...filtered].reverse();
  const totalPages = Math.max(1, Math.ceil(sorted.length / lf.pageSize));
  const currentPage = Math.min(Math.max(1, lf.page), totalPages);
  const startIdx = (currentPage - 1) * lf.pageSize;
  const pageRows = sorted.slice(startIdx, startIdx + lf.pageSize);
  const filteredSummary = summarizeOperations(filtered);

  const rowsHtml = pageRows
    .map((op) => {
      const cashClass =
        op.cashDelta > 0 ? 'pill-good' : op.cashDelta < 0 ? 'pill-bad' : 'pill-neutral';
      const itemsText =
        op.items.length > 0
          ? op.items
              .map(
                (i) =>
                  `${escapeHtml(i.productName)}: ${i.qtyDelta > 0 ? `+${i.qtyDelta}` : i.qtyDelta} шт. (${i.stockBefore} → ${i.stockAfter})`
              )
              .join('<br/>')
          : '<span class="muted-text">— (денежная операция)</span>';

      return `
        <tr>
          <td data-label="ID"><strong>${escapeHtml(op.id)}</strong></td>
          <td data-label="Время">Д${op.day} • ${escapeHtml(op.timeLabel)}</td>
          <td data-label="Точка">${escapeHtml(op.storeName)}</td>
          <td data-label="Тип">${escapeHtml(op.typeLabel)}</td>
          <td data-label="Источник"><span class="pill-neutral">${escapeHtml(op.sourceLabel)}</span></td>
          <td data-label="Товары"><span>${itemsText}</span></td>
          <td data-label="Касса">
            <div>
              <span class="${cashClass}">${fmtSignedRub(op.cashDelta)}</span>
              <div class="muted-text">${fmtRub(op.cashBefore)} → ${fmtRub(op.cashAfter)}</div>
            </div>
          </td>
          <td data-label="Описание">${escapeHtml(op.note)}</td>
        </tr>
      `;
    })
    .join('');

  return `
    <section class="card" aria-label="Журнал операций и сверка итогов">
      <div class="section-head">
        <div>
          <h2>Журнал операций и бухгалтерская сверка</h2>
          <p class="muted-text">В итог за период входят только выручка и операционные расходы бизнеса (закупки, аренда, открытие новых точек). Деньги, которые забрал игрок, показаны отдельно и не занижают прибыль.</p>
        </div>
        <span class="${recon.isBalanced ? 'pill-good' : 'pill-bad'}" data-testid="reconciliation-status">
          ${recon.isBalanced ? 'Сверка пройдена: расхождение 0 ₽ / 0 шт.' : 'Обнаружено расхождение!'}
        </span>
      </div>

      <div class="recon-grid" data-testid="reconciliation-panel">
        <div class="recon-box">
          <strong>Сверка кассы бизнеса</strong>
          <div class="recon-formula">
            Капитал (${fmtRub(recon.initialCapital)}) + Выручка (${fmtRub(recon.revenue)}) − Расходы (${fmtRub(recon.businessExpenses)}) − Забрал игрок (${fmtRub(recon.ownerWithdrawn)})
          </div>
          <div class="recon-numbers">
            <span>По журналу: ${fmtRub(recon.expectedBusinessCash)}</span>
            <span>В кассе: ${fmtRub(recon.actualBusinessCash)}</span>
            <span class="pill-good" data-testid="recon-cash-diff">Расхождение: ${fmtRub(recon.cashDiscrepancy)}</span>
          </div>
        </div>

        <div class="recon-box">
          <strong>Сверка личных изъятий и результата</strong>
          <div class="recon-formula">
            Расходы бизнеса = Закупки (${fmtRub(recon.supplyCost)}) + Аренда (${fmtRub(recon.operatingExpense)}) + Развитие (${fmtRub(recon.expansionCost)}). Личный вывод (${fmtRub(recon.ownerWithdrawn)}) учитывается отдельно.
          </div>
          <div class="recon-numbers">
            <span>Результат периода: ${fmtSignedRub(recon.netOperatingResult)}</span>
            <span class="pill-plum" data-testid="recon-owner-diff">Вывод расх.: ${fmtRub(recon.ownerDiscrepancy)}</span>
          </div>
        </div>

        <div class="recon-box">
          <strong>Сверка складских остатков</strong>
          <div class="recon-formula">
            Сумма всех приходов и списаний по каждому товару и каждой открытой точке сравнивается с текущими остатками на полках.
          </div>
          <div class="recon-numbers">
            <span>Поступило: ${recon.unitsSupplied} шт. • Продано: ${recon.unitsSold} шт.</span>
            <span class="pill-good" data-testid="recon-stock-diff">Расхождение: ${recon.stockDiscrepancy} шт.</span>
          </div>
        </div>
      </div>

      <div class="filters-bar">
        <input type="search" class="input-compact" id="led-query" data-testid="led-query" placeholder="Поиск по ID, товару, заметке..." value="${escapeHtml(lf.query)}" />
        <select class="input-compact" id="led-store" data-testid="led-store">
          <option value="all">Все точки</option>
          ${state.stores
            .map(
              (s) =>
                `<option value="${s.id}" ${lf.storeId === s.id ? 'selected' : ''}>${escapeHtml(s.shortName)}</option>`
            )
            .join('')}
        </select>
        <select class="input-compact" id="led-type" data-testid="led-type">
          <option value="all">Все типы операций</option>
          ${Object.entries(OPERATION_TYPE_LABELS)
            .map(
              ([k, label]) =>
                `<option value="${k}" ${lf.type === k ? 'selected' : ''}>${escapeHtml(label)}</option>`
            )
            .join('')}
        </select>
        <select class="input-compact" id="led-source" data-testid="led-source">
          <option value="all">Все источники</option>
          ${Object.entries(OPERATION_SOURCE_LABELS)
            .map(
              ([k, label]) =>
                `<option value="${k}" ${lf.source === k ? 'selected' : ''}>${escapeHtml(label)}</option>`
            )
            .join('')}
        </select>
        <select class="input-compact" id="led-product" data-testid="led-product">
          <option value="all">Все товары</option>
          ${PRODUCTS.map(
            (p) =>
              `<option value="${p.id}" ${lf.productId === p.id ? 'selected' : ''}>${escapeHtml(p.name)}</option>`
          ).join('')}
        </select>
        <input type="number" min="1" class="input-compact" id="led-day-from" placeholder="День от" value="${escapeHtml(lf.dayFrom)}" />
        <input type="number" min="1" class="input-compact" id="led-day-to" placeholder="День до" value="${escapeHtml(lf.dayTo)}" />
        <button class="btn btn-sm" data-action="reset-ledger-filters" data-testid="led-reset-filters">Сбросить фильтры</button>
      </div>

      <div class="inline-action-group" style="margin-bottom:10px;" data-testid="led-filtered-summary">
        <span class="pill-neutral">Выборка: ${filteredSummary.operationCount} зап.</span>
        <span class="pill-good">Выручка выборки: ${fmtRub(filteredSummary.revenue)}</span>
        <span class="pill-warn">Закупки выборки: ${fmtRub(filteredSummary.supplyCost)}</span>
        <span class="pill-neutral">Чистый поток выборки: ${fmtSignedRub(filteredSummary.netCashDelta)}</span>
      </div>

      <div class="table-scroll">
        <table class="responsive-table">
          <thead>
            <tr>
              <th>ID</th>
              <th>Время</th>
              <th>Точка</th>
              <th>Тип</th>
              <th>Источник</th>
              <th>Товары и остаток</th>
              <th>Касса</th>
              <th>Описание</th>
            </tr>
          </thead>
          <tbody>
            ${
              rowsHtml ||
              '<tr><td colspan="8" class="muted-text">По выбранным фильтрам записей нет.</td></tr>'
            }
          </tbody>
        </table>
      </div>

      <div class="pagination-bar">
        <span class="muted-text">Показано ${pageRows.length} из ${sorted.length} записей (стр. ${currentPage} из ${totalPages})</span>
        <div class="inline-action-group">
          <button class="btn btn-sm" data-action="ledger-page" data-page="${currentPage - 1}" ${currentPage <= 1 ? 'disabled' : ''}>Назад</button>
          <button class="btn btn-sm" data-action="ledger-page" data-page="${currentPage + 1}" ${currentPage >= totalPages ? 'disabled' : ''}>Вперёд</button>
        </div>
      </div>
    </section>
  `;
}

function renderAutomationTab(state) {
  const stageMeta = STAGES[state.stage];
  const unlocked = getUnlockedProducts(state.stage);
  const rf = ui.ruleForm;

  const rulesHtml = state.automationRules
    .map((rule) => {
      const product = getProductById(rule.productId);
      const storeLabel =
        rule.storeId === 'all'
          ? 'Вся сеть (все точки)'
          : state.stores.find((s) => s.id === rule.storeId)?.shortName || rule.storeId;

      return `
        <div class="rule-card" data-testid="rule-card-${rule.id}">
          <div class="rule-card-head">
            <div>
              <strong>${escapeHtml(rule.name)}</strong>
              <span class="${rule.enabled ? 'pill-good' : 'pill-neutral'}">${rule.enabled ? 'Активно' : 'Пауза'}</span>
            </div>
            <div class="inline-action-group">
              <button class="btn btn-sm" data-action="toggle-rule" data-rule-id="${rule.id}">${rule.enabled ? 'Отключить' : 'Включить'}</button>
              <button class="btn btn-sm btn-danger" data-action="delete-rule" data-rule-id="${rule.id}">Удалить</button>
            </div>
          </div>
          <div class="muted-text">
            Точка: <strong>${escapeHtml(storeLabel)}</strong> • Товар: <strong>${escapeHtml(product?.name || rule.productId)}</strong> •
            Порог: <strong>≤ ${rule.threshold} шт.</strong> → Заказать <strong>${rule.orderQty} шт.</strong> •
            Резерв кассы: <strong>${fmtRub(rule.minCashReserve)}</strong> (${rule.allowPartialOnLowCash ? 'допускает частичный заказ' : 'строго полный заказ'})
          </div>
          <div class="inline-action-group">
            <span class="pill-neutral">Срабатываний: ${rule.triggerCount}</span>
            <span class="pill-warn">Последний статус: ${escapeHtml(rule.lastStatus)}</span>
          </div>
        </div>
      `;
    })
    .join('');

  const logRows = state.automationLog
    .slice(0, 30)
    .map((entry) => {
      const badgeCls =
        entry.status === 'executed'
          ? 'pill-good'
          : entry.status === 'partial_cash'
            ? 'pill-warn'
            : 'pill-bad';
      const statusText =
        entry.status === 'executed'
          ? 'Выполнено'
          : entry.status === 'partial_cash'
            ? 'Частично (нехватка денег)'
            : 'Отменено (нехватка денег)';
      return `
        <tr>
          <td data-label="Время">Д${entry.day} ${escapeHtml(entry.timeLabel)}</td>
          <td data-label="Точка">${escapeHtml(entry.storeName)}</td>
          <td data-label="Товар">${escapeHtml(entry.productName)}</td>
          <td data-label="Итог"><span class="${badgeCls}">${statusText}</span></td>
          <td data-label="Остаток">${entry.stockBefore} → ${entry.stockAfter} шт.</td>
          <td data-label="Касса">${entry.cashDelta !== 0 ? fmtSignedRub(entry.cashDelta) : '0 ₽'}</td>
          <td data-label="Подробности">${escapeHtml(entry.explanation)}</td>
        </tr>
      `;
    })
    .join('');

  return `
    <section class="two-col" aria-label="Правила автоматизации">
      <div class="card">
        <div class="section-head">
          <div>
            <h2>Новое правило автозаказа</h2>
            <p class="muted-text">Лимит на этапе «${escapeHtml(stageMeta.name)}»: ${state.automationRules.length} из ${stageMeta.maxAutomationRules} правил.</p>
          </div>
        </div>

        <div class="form-grid">
          <div class="field field-full">
            <label>Название правила</label>
            <input type="text" class="input-compact" id="rule-name" data-testid="rule-name" placeholder="Например: Автозаказ кофе утром" value="${escapeHtml(rf.name)}" />
          </div>
          <div class="field">
            <label>Точка</label>
            <select class="input-compact" id="rule-store" data-testid="rule-store">
              ${
                stageMeta.allowsNetworkRules
                  ? `<option value="all" ${rf.storeId === 'all' ? 'selected' : ''}>Вся сеть (все точки)</option>`
                  : ''
              }
              ${state.stores
                .map(
                  (s) =>
                    `<option value="${s.id}" ${rf.storeId === s.id ? 'selected' : ''}>${escapeHtml(s.shortName)}</option>`
                )
                .join('')}
            </select>
          </div>
          <div class="field">
            <label>Товар</label>
            <select class="input-compact" id="rule-product" data-testid="rule-product">
              ${unlocked
                .map(
                  (p) =>
                    `<option value="${p.id}" ${rf.productId === p.id ? 'selected' : ''}>${escapeHtml(p.name)} (${getUnitSupplyCost(p, state.stage)} ₽)</option>`
                )
                .join('')}
            </select>
          </div>
          <div class="field">
            <label>Заказать при остатке ≤ (шт.)</label>
            <input type="number" min="0" class="input-compact" id="rule-threshold" data-testid="rule-threshold" value="${rf.threshold}" />
          </div>
          <div class="field">
            <label>Количество заказа (шт.)</label>
            <input type="number" min="1" class="input-compact" id="rule-qty" data-testid="rule-qty" value="${rf.orderQty}" />
          </div>
          <div class="field field-full">
            <label>Неснижаемый резерв кассы (₽)</label>
            <input type="number" min="0" class="input-compact" id="rule-reserve" data-testid="rule-reserve" value="${rf.minCashReserve}" />
          </div>
          <div class="field field-full">
            <label class="checkbox-row">
              <input type="checkbox" id="rule-partial" data-testid="rule-partial" ${rf.allowPartialOnLowCash ? 'checked' : ''} />
              <span>При нехватке денег закупить доступную часть вместо отмены</span>
            </label>
          </div>
        </div>

        <div class="inline-action-group" style="margin-top:12px;">
          <button class="btn btn-primary" data-action="create-rule" data-testid="create-rule-btn">Создать правило</button>
          <button class="btn btn-teal" data-action="run-automation" data-testid="run-automation-btn">Проверить правила сейчас</button>
        </div>
      </div>

      <div class="card">
        <div class="section-head">
          <div>
            <h2>Активные правила и журнал срабатываний</h2>
            <p class="muted-text">Правила проверяются автоматически после каждой волны покупателей или вручную кнопкой.</p>
          </div>
        </div>

        <div class="rules-list" style="margin-bottom:14px;">
          ${rulesHtml || '<p class="muted-text">Правила ещё не созданы. Добавьте первое правило автозаказа слева.</p>'}
        </div>

        <h3>Журнал срабатываний автоматизации</h3>
        <div class="table-scroll" style="margin-top:8px;" data-testid="automation-log">
          <table class="responsive-table">
            <thead>
              <tr>
                <th>Время</th>
                <th>Точка</th>
                <th>Товар</th>
                <th>Итог</th>
                <th>Остаток</th>
                <th>Касса</th>
                <th>Что произошло</th>
              </tr>
            </thead>
            <tbody>
              ${logRows || '<tr><td colspan="7" class="muted-text">Срабатываний автоматизации пока не было.</td></tr>'}
            </tbody>
          </table>
        </div>
      </div>
    </section>
  `;
}

function renderAdaptationTab(state) {
  const activeStore =
    state.stores.find((s) => s.id === state.activeStoreId) || state.stores[0];
  const forecast = getDemandForecast(state, activeStore.id);

  const forecastRows = forecast
    .map((row) => {
      const deltaSign = row.shareDeltaPct > 0 ? `+${row.shareDeltaPct}%` : `${row.shareDeltaPct}%`;
      const multCls =
        row.demandMultiplier > 1.04
          ? 'pill-good'
          : row.demandMultiplier < 0.96
            ? 'pill-bad'
            : 'pill-neutral';

      return `
        <tr data-testid="adp-row-${activeStore.id}-${row.productId}">
          <td data-label="Товар"><strong>${row.icon} ${escapeHtml(row.productName)}</strong></td>
          <td data-label="Множитель"><span class="${multCls}" data-testid="adp-mult-${activeStore.id}-${row.productId}">${row.demandMultiplier.toFixed(2)}×</span></td>
          <td data-label="Продано">${row.adp.observedSalesUnits} шт. (честная: ${row.adp.fairPriceUnits})</td>
          <td data-label="Дефициты">${row.adp.observedStockoutHits}</td>
          <td data-label="Отказы цены">${row.adp.observedHighPriceSkips}</td>
          <td data-label="Прогноз доли">
            <span><strong>${row.adaptedSharePct}%</strong> <span class="muted-text">(база ${row.baselineSharePct}%, ${deltaSign})</span></span>
          </td>
          <td data-label="Сигналы">${escapeHtml(row.adp.reason)}</td>
        </tr>
      `;
    })
    .join('');

  const historyRows = state.adaptation.history
    .slice(0, 15)
    .map(
      (h) => `
      <tr>
        <td data-label="День">Д${h.day}</td>
        <td data-label="Точка">${escapeHtml(h.storeName)}</td>
        <td data-label="Товар">${escapeHtml(h.productName)}</td>
        <td data-label="Сдвиг">${h.prevMultiplier !== null ? `${h.prevMultiplier.toFixed(2)}× → ${h.nextMultiplier.toFixed(2)}×` : `${h.nextMultiplier.toFixed(2)}×`}</td>
        <td data-label="Причина">${escapeHtml(h.reason)}</td>
      </tr>
    `
    )
    .join('');

  return `
    <section class="card" aria-label="Адаптация спроса по накопленным данным">
      <div class="section-head">
        <div>
          <h2>Адаптация спроса по накопленным данным</h2>
          <p class="muted-text">
            Начальное состояние всех товаров: <strong>1.00×</strong> (диапазон <strong>0.55× .. 1.85×</strong>).
            Сигналы: количество покупок по справедливой цене повышает интерес, а частый дефицит (пустые полки) и отказы от завышенной цены охлаждают спрос.
            <strong>Причинность:</strong> адаптация влияет только на будущие волны покупателей и прогноз, но никогда не меняет проведённые операции журнала и баланс кассы.
          </p>
        </div>
        <div class="inline-action-group">
          <span class="pill-neutral" data-testid="adaptation-reset-count">Сбросов адаптации: ${state.adaptation.resetCount}</span>
          <button class="btn btn-danger" data-action="reset-adaptation" data-testid="reset-adaptation-btn">Сбросить адаптацию к 1.00×</button>
        </div>
      </div>

      <div class="section-head" style="margin-top:6px;">
        <h3>Прогноз и сигналы точки: ${escapeHtml(activeStore.name)}</h3>
        <span class="pill-plum">Применимо только к будущим покупкам</span>
      </div>

      <div class="table-scroll">
        <table class="responsive-table">
          <thead>
            <tr>
              <th>Товар</th>
              <th>Множитель</th>
              <th>Накоплено продаж</th>
              <th>Дефициты</th>
              <th>Отказы цены</th>
              <th>Прогноз доли спроса</th>
              <th>Какие данные сдвинули поведение</th>
            </tr>
          </thead>
          <tbody>${forecastRows}</tbody>
        </table>
      </div>

      <h3 style="margin-top:16px;">История изменений параметров адаптации</h3>
      <div class="table-scroll" style="margin-top:8px;" data-testid="adaptation-history">
        <table class="responsive-table">
          <thead>
            <tr>
              <th>День</th>
              <th>Точка</th>
              <th>Товар</th>
              <th>Сдвиг</th>
              <th>Объяснение</th>
            </tr>
          </thead>
          <tbody>
            ${historyRows || '<tr><td colspan="5" class="muted-text">Пока накоплено недостаточно сдвигов от базового 1.00×.</td></tr>'}
          </tbody>
        </table>
      </div>
    </section>
  `;
}

function renderProgressionTab(state, progress) {
  const currentIdx = STAGE_ORDER.indexOf(state.stage);

  const stageCards = STAGE_ORDER.map((id, idx) => {
    const meta = STAGES[id];
    const isCurrent = id === state.stage;
    const isDone = idx < currentIdx;
    const statusLabel = isCurrent ? 'Текущий этап' : isDone ? 'Пройден' : 'Следующий этап';

    const unlocks = meta.unlocksSummary
      .map((u) => `<li>${escapeHtml(u)}</li>`)
      .join('');

    let requirementsBlock = '';
    if (!isDone && !isCurrent && progress.nextStage?.id === id) {
      const checksHtml = progress.checks
        .map((c) => {
          const pct = Math.min(100, Math.round((c.current / c.target) * 100));
          return `
            <li class="check-item">
              <div class="recon-numbers">
                <span>${escapeHtml(c.label)}</span>
                <span class="${c.passed ? 'pill-good' : 'pill-warn'}">${c.current.toLocaleString('ru-RU')} / ${c.target.toLocaleString('ru-RU')}</span>
              </div>
              <div class="progress-track">
                <div class="progress-fill ${c.passed ? 'is-done' : ''}" style="width:${pct}%"></div>
              </div>
            </li>
          `;
        })
        .join('');

      requirementsBlock = `
        <div style="margin-top:8px;">
          <strong>Условия перехода (${fmtRub(meta.upgradeCost.total)}):</strong>
          <p class="muted-text" style="margin:4px 0 8px;">Открытие точки ${fmtRub(meta.upgradeCost.expansionFee)} + стартовая выкладка товаров ${fmtRub(meta.upgradeCost.starterStockCost)}</p>
          <ul class="check-list">${checksHtml}</ul>
          <button
            class="btn ${progress.canUpgrade ? 'btn-primary' : ''}"
            style="width:100%;margin-top:10px;"
            data-action="upgrade-stage"
            data-testid="upgrade-stage-btn"
            ${progress.canUpgrade ? '' : 'disabled'}
          >
            ${progress.canUpgrade ? `Открыть этап «${escapeHtml(meta.name)}» за ${fmtRub(meta.upgradeCost.total)}` : 'Выполните все условия выше'}
          </button>
        </div>
      `;
    }

    return `
      <article class="stage-card ${isCurrent ? 'is-current' : ''} ${isDone ? 'is-done' : ''}" data-testid="stage-card-${id}">
        <div class="world-side-title">
          <h3>${meta.order}. ${escapeHtml(meta.name)}</h3>
          <span class="${isCurrent ? 'pill-warn' : isDone ? 'pill-good' : 'pill-neutral'}">${statusLabel}</span>
        </div>
        <p class="muted-text">${escapeHtml(meta.description)}</p>
        <div>
          <strong>Возможности этапа:</strong>
          <ul style="margin:6px 0 0 18px;padding:0;font-size:0.86rem;">${unlocks}</ul>
        </div>
        ${requirementsBlock}
      </article>
    `;
  }).join('');

  return `
    <section class="card" aria-label="Развитие бизнеса от ларька до торговой сети">
      <div class="section-head">
        <div>
          <h2>Путь развития: от ларька до торговой сети</h2>
          <p class="muted-text">Каждый этап открывает новую точку с отдельным складом и потоком покупателей, расширяет ассортимент и даёт инструменты масштабирования.</p>
        </div>
      </div>
      <div class="stages-grid">${stageCards}</div>
    </section>
  `;
}

function renderResetModal() {
  if (!ui.showResetModal) return '';
  return `
    <div class="modal-backdrop" data-testid="confirm-reset-modal" role="dialog" aria-modal="true" aria-label="Подтверждение новой игры">
      <div class="modal-box">
        <h3>Начать игру заново?</h3>
        <p class="muted-text">Весь текущий прогресс, магазины, журнал операций и параметры адаптации в браузере будут сброшены к стартовому ларьку (День 1, 12 000 ₽ в кассе).</p>
        <div class="inline-action-group" style="justify-content:flex-end;">
          <button class="btn" data-action="close-reset-modal" data-testid="cancel-reset-btn">Отмена</button>
          <button class="btn btn-danger" data-action="confirm-reset-game" data-testid="confirm-reset-btn">Сбросить и начать заново</button>
        </div>
      </div>
    </div>
  `;
}

function render() {
  const root = document.getElementById('app');
  if (!root) return;

  const state = ui.state;
  const recon = reconcileLedger(state);
  const progress = getProgressionStatus(state);

  let activeTabHtml = '';
  if (ui.activeTab === 'inventory') activeTabHtml = renderInventoryTab(state);
  else if (ui.activeTab === 'ledger') activeTabHtml = renderLedgerTab(state, recon);
  else if (ui.activeTab === 'automation') activeTabHtml = renderAutomationTab(state);
  else if (ui.activeTab === 'adaptation') activeTabHtml = renderAdaptationTab(state);
  else activeTabHtml = renderProgressionTab(state, progress);

  root.innerHTML = `
    ${renderTopbar(state, progress)}
    ${renderKpiHud(state, recon)}
    ${renderWorldScene(state)}
    ${renderControlsBar(state)}
    <div class="feedback-banner feedback-${ui.feedback.kind}" data-testid="feedback-banner" role="status">
      <span>${escapeHtml(ui.feedback.text)}</span>
    </div>
    ${renderTabsNav(state)}
    ${activeTabHtml}
    ${renderResetModal()}
  `;
}

function readNum(selector, fallback) {
  const el = document.querySelector(selector);
  if (!el) return fallback;
  const val = Number(el.value);
  return Number.isFinite(val) ? val : fallback;
}

function handleClick(event) {
  const storeTarget = event.target.closest('[data-select-store]');
  if (storeTarget) {
    const storeId = storeTarget.getAttribute('data-select-store');
    const next = setActiveStore(ui.state, storeId);
    commitState(next, 'info', `Выбрана точка: ${next.stores.find((s) => s.id === storeId)?.name || storeId}.`);
    return;
  }

  const btn = event.target.closest('[data-action]');
  if (!btn) return;
  const action = btn.getAttribute('data-action');

  if (action === 'go-tab') {
    ui.activeTab = btn.getAttribute('data-tab');
    render();
    return;
  }

  if (action === 'select-store') {
    const storeId = btn.getAttribute('data-store-id');
    const next = setActiveStore(ui.state, storeId);
    commitState(next, 'info', `Активная точка переключена: ${next.stores.find((s) => s.id === storeId)?.name}.`);
    return;
  }

  if (action === 'supply') {
    const storeId = btn.getAttribute('data-store-id');
    const productId = btn.getAttribute('data-product-id');
    const qty = readNum(`[data-qty-input="${storeId}:${productId}"]`, 10);
    const res = supplyProduct(ui.state, { storeId, productId, qty, source: 'manual' });
    if (res.ok) commitState(res.state, 'ok', res.message);
    else {
      ui.feedback = { kind: 'error', text: res.message };
      render();
    }
    return;
  }

  if (action === 'sell') {
    const storeId = btn.getAttribute('data-store-id');
    const productId = btn.getAttribute('data-product-id');
    const qty = readNum(`[data-qty-input="${storeId}:${productId}"]`, 1);
    const res = sellProduct(ui.state, { storeId, productId, qty, source: 'manual' });
    if (res.ok) commitState(res.state, 'ok', res.message);
    else {
      ui.feedback = { kind: 'error', text: res.message };
      render();
    }
    return;
  }

  if (action === 'save-price') {
    const storeId = btn.getAttribute('data-store-id');
    const productId = btn.getAttribute('data-product-id');
    const retailPrice = readNum(`[data-price-input="${storeId}:${productId}"]`, 0);
    const res = setRetailPrice(ui.state, { storeId, productId, retailPrice });
    if (res.ok) commitState(res.state, 'ok', res.message);
    else {
      ui.feedback = { kind: 'error', text: res.message };
      render();
    }
    return;
  }

  if (action === 'transfer-stock') {
    const fromStoreId = document.getElementById('transfer-from')?.value;
    const toStoreId = document.getElementById('transfer-to')?.value;
    const productId = document.getElementById('transfer-product')?.value;
    const qty = readNum('#transfer-qty', 1);
    ui.transferForm = { fromStoreId, toStoreId, productId, qty };
    const res = transferStock(ui.state, { fromStoreId, toStoreId, productId, qty });
    if (res.ok) commitState(res.state, 'ok', res.message);
    else {
      ui.feedback = { kind: 'error', text: res.message };
      render();
    }
    return;
  }

  if (action === 'withdraw-owner') {
    const amount = readNum('#withdraw-amount-input', ui.withdrawInput);
    ui.withdrawInput = amount;
    const res = withdrawOwnerCash(ui.state, { amount, storeId: ui.state.activeStoreId });
    if (res.ok) commitState(res.state, 'ok', res.message);
    else {
      ui.feedback = { kind: 'error', text: res.message };
      render();
    }
    return;
  }

  if (action === 'sim-wave') {
    const res = simulateCustomerWave(ui.state, { trafficMode: ui.simTrafficMode });
    commitState(res.state, res.waveStats.stockouts > 0 && res.waveStats.unitsSold === 0 ? 'error' : 'ok', res.message);
    return;
  }

  if (action === 'sim-days') {
    const days = Number(btn.getAttribute('data-days') || 1);
    const res = simulateDays(ui.state, { days, trafficMode: ui.simTrafficMode });
    if (res.ok) commitState(res.state, 'ok', res.message);
    return;
  }

  if (action === 'sim-custom-days') {
    const days = readNum('#sim-days-input', ui.simDaysInput);
    ui.simDaysInput = days;
    const res = simulateDays(ui.state, { days, trafficMode: ui.simTrafficMode });
    if (res.ok) commitState(res.state, 'ok', res.message);
    else {
      ui.feedback = { kind: 'error', text: res.message };
      render();
    }
    return;
  }

  if (action === 'create-rule') {
    const name = document.getElementById('rule-name')?.value || '';
    const storeId = document.getElementById('rule-store')?.value || ui.state.activeStoreId;
    const productId = document.getElementById('rule-product')?.value || 'coffee';
    const threshold = readNum('#rule-threshold', 10);
    const orderQty = readNum('#rule-qty', 20);
    const minCashReserve = readNum('#rule-reserve', 0);
    const allowPartialOnLowCash = Boolean(document.getElementById('rule-partial')?.checked);

    ui.ruleForm = { name, storeId, productId, threshold, orderQty, minCashReserve, allowPartialOnLowCash };
    const res = upsertAutomationRule(ui.state, ui.ruleForm);
    if (res.ok) {
      ui.ruleForm.name = '';
      commitState(res.state, 'ok', res.message);
    } else {
      ui.feedback = { kind: 'error', text: res.message };
      render();
    }
    return;
  }

  if (action === 'run-automation') {
    const res = evaluateAutomationRules(ui.state, { trigger: 'manual' });
    commitState(res.state, res.executions.some((e) => e.status === 'rejected_cash') ? 'error' : 'ok', res.message);
    return;
  }

  if (action === 'toggle-rule') {
    const res = toggleAutomationRule(ui.state, btn.getAttribute('data-rule-id'));
    if (res.ok) commitState(res.state, 'info', res.message);
    return;
  }

  if (action === 'delete-rule') {
    const res = deleteAutomationRule(ui.state, btn.getAttribute('data-rule-id'));
    if (res.ok) commitState(res.state, 'info', res.message);
    return;
  }

  if (action === 'reset-adaptation') {
    const res = resetAdaptationOnly(ui.state);
    commitState(res.state, 'ok', res.message);
    return;
  }

  if (action === 'upgrade-stage') {
    const res = upgradeBusinessStage(ui.state);
    if (res.ok) {
      ui.ruleForm.storeId = res.state.activeStoreId;
      commitState(res.state, 'ok', res.message);
    } else {
      ui.feedback = { kind: 'error', text: res.message };
      render();
    }
    return;
  }

  if (action === 'ledger-page') {
    ui.ledgerFilter.page = Number(btn.getAttribute('data-page') || 1);
    render();
    return;
  }

  if (action === 'reset-ledger-filters') {
    ui.ledgerFilter = {
      ...ui.ledgerFilter,
      storeId: 'all',
      type: 'all',
      source: 'all',
      productId: 'all',
      dayFrom: '',
      dayTo: '',
      query: '',
      page: 1,
    };
    render();
    return;
  }

  if (action === 'export-json') {
    const blob = new Blob([serializeState(ui.state)], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `retail-sim-day-${ui.state.day}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    ui.feedback = { kind: 'info', text: 'Снимок состояния выгружен в JSON-файл.' };
    render();
    return;
  }

  if (action === 'open-reset-modal') {
    ui.showResetModal = true;
    render();
    return;
  }

  if (action === 'close-reset-modal') {
    ui.showResetModal = false;
    render();
    return;
  }

  if (action === 'confirm-reset-game') {
    ui.showResetModal = false;
    ui.activeTab = 'inventory';
    ui.ruleForm.storeId = 'store-kiosk';
    const fresh = resetSavedProgress();
    commitState(fresh, 'ok', 'Начата новая игра: стартовый ларёк, День 1, 12 000 ₽ в кассе.');
  }
}

function handleInputOrChange(event) {
  const id = event.target.id;
  if (!id) return;

  if (id === 'sim-traffic-select') {
    ui.simTrafficMode = event.target.value;
    return;
  }
  if (id === 'sim-days-input') {
    ui.simDaysInput = Number(event.target.value || 1);
    return;
  }
  if (id === 'withdraw-amount-input') {
    ui.withdrawInput = Number(event.target.value || 100);
    return;
  }

  if (id === 'inv-search') {
    ui.inventoryFilter.query = event.target.value;
    render();
    const el = document.getElementById('inv-search');
    if (el) {
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    }
    return;
  }
  if (id === 'inv-store-filter') {
    ui.inventoryFilter.storeId = event.target.value;
    render();
    return;
  }
  if (id === 'inv-stock-filter') {
    ui.inventoryFilter.stockStatus = event.target.value;
    render();
    return;
  }
  if (id === 'inv-trend-filter') {
    ui.inventoryFilter.trend = event.target.value;
    render();
    return;
  }

  if (id === 'led-query') {
    ui.ledgerFilter.query = event.target.value;
    ui.ledgerFilter.page = 1;
    render();
    const el = document.getElementById('led-query');
    if (el) {
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    }
    return;
  }
  if (id === 'led-store') {
    ui.ledgerFilter.storeId = event.target.value;
    ui.ledgerFilter.page = 1;
    render();
    return;
  }
  if (id === 'led-type') {
    ui.ledgerFilter.type = event.target.value;
    ui.ledgerFilter.page = 1;
    render();
    return;
  }
  if (id === 'led-source') {
    ui.ledgerFilter.source = event.target.value;
    ui.ledgerFilter.page = 1;
    render();
    return;
  }
  if (id === 'led-product') {
    ui.ledgerFilter.productId = event.target.value;
    ui.ledgerFilter.page = 1;
    render();
    return;
  }
  if (id === 'led-day-from') {
    ui.ledgerFilter.dayFrom = event.target.value;
    ui.ledgerFilter.page = 1;
    render();
    return;
  }
  if (id === 'led-day-to') {
    ui.ledgerFilter.dayTo = event.target.value;
    ui.ledgerFilter.page = 1;
    render();
  }
}

document.addEventListener('click', handleClick);
document.addEventListener('change', handleInputOrChange);
document.addEventListener('input', (e) => {
  if (e.target.id === 'inv-search' || e.target.id === 'led-query') {
    handleInputOrChange(e);
  }
});

// Экспортируем контроллер для отладки и проверки состояния в браузерных тестах
window.__RETAIL_SIM__ = {
  getState: () => ui.state,
  reconcile: () => reconcileLedger(ui.state),
};

render();
