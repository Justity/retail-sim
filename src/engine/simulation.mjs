/**
 * Чистый игровой движок «От ларька до торговой сети».
 * Управляет точками, складом, кассой, личными изъятиями, этапами развития,
 * правилами автоматизации, генерацией покупательского потока и адаптацией спроса.
 */

import {
  INITIAL_CAPITAL,
  INITIAL_KIOSK_STOCK,
  PRODUCTS,
  SHOP_STARTER_STOCK,
  STAGE_ORDER,
  STAGES,
  STORES,
  SUPERMARKET_STARTER_STOCK,
  WAVE_SLOTS,
  getProductById,
  getStageIndex,
  getStoreMetaById,
  getUnitSupplyCost,
  getUnlockedProducts,
  isUnlockedAtStage,
} from './catalog.mjs';
import { createRng } from './rng.mjs';
import {
  computePriceElasticity,
  createDefaultProductAdaptation,
  createInitialAdaptationState,
  recordAdaptationSignals,
  resetAdaptationParams,
} from './adaptation.mjs';
import { appendLedgerOperation, reconcileLedger, summarizeOperations } from './ledger.mjs';

export const STATE_VERSION = 1;

function cloneState(state) {
  return structuredClone(state);
}

function createStoreRecord(storeMeta, stageId) {
  const inventory = {};
  const prices = {};
  for (const product of PRODUCTS) {
    inventory[product.id] = 0;
    prices[product.id] = product.defaultPrice;
  }
  return {
    id: storeMeta.id,
    name: storeMeta.name,
    shortName: storeMeta.shortName,
    unlockedAtStage: storeMeta.unlockStage,
    openedDay: stageId === 'kiosk' ? 1 : null,
    dailyRent: storeMeta.dailyRent,
    inventory,
    prices,
  };
}

function pushEvent(state, kind, text, storeId = null) {
  state.recentEvents.unshift({
    id: `EVT-${state.day}-${state.recentEvents.length + 1}`,
    day: state.day,
    timeLabel: state.timeLabel,
    kind,
    storeId,
    text,
  });
  if (state.recentEvents.length > 24) {
    state.recentEvents.length = 24;
  }
}

export function createInitialGameState(options = {}) {
  const seed = Number.isFinite(options.seed) ? Math.trunc(options.seed) : 20261208;
  const kioskMeta = getStoreMetaById('store-kiosk');

  const state = {
    version: STATE_VERSION,
    stage: 'kiosk',
    day: 1,
    waveIndex: 0,
    timeLabel: '08:00',
    seed,
    rngCounter: 0,
    businessCash: 0,
    ownerCash: 0,
    rentArrears: 0,
    activeStoreId: 'store-kiosk',
    nextOperationSeq: 1,
    nextRuleSeq: 1,
    stores: [createStoreRecord(kioskMeta, 'kiosk')],
    ledger: [],
    automationRules: [],
    automationLog: [],
    adaptation: createInitialAdaptationState(),
    recentEvents: [],
    lastAnimation: null,
  };

  // Стартовый капитал и стартовая поставка фиксируются через журнал — полная прозрачность баланса
  appendLedgerOperation(state, {
    type: 'capital_in',
    source: 'system',
    storeId: 'store-kiosk',
    cashDelta: INITIAL_CAPITAL,
    items: [],
    note: 'Стартовый капитал предпринимателя в кассу ларька',
  });

  const kioskStore = state.stores[0];
  const supplyItems = [];
  let totalSupplyCost = 0;
  for (const entry of INITIAL_KIOSK_STOCK) {
    const product = getProductById(entry.productId);
    const unitCost = getUnitSupplyCost(product, 'kiosk');
    const lineTotal = unitCost * entry.qty;
    const stockBefore = kioskStore.inventory[product.id] || 0;
    const stockAfter = stockBefore + entry.qty;
    kioskStore.inventory[product.id] = stockAfter;
    totalSupplyCost += lineTotal;
    supplyItems.push({
      productId: product.id,
      productName: product.name,
      qtyDelta: entry.qty,
      unitPrice: unitCost,
      lineTotal,
      stockBefore,
      stockAfter,
    });
  }

  appendLedgerOperation(state, {
    type: 'supply',
    source: 'system',
    storeId: 'store-kiosk',
    cashDelta: -totalSupplyCost,
    items: supplyItems,
    note: 'Стартовая выкладка товаров в ларёк «У остановки»',
  });

  pushEvent(
    state,
    'info',
    'Открыт ларёк «У остановки». В кассе 12 000 ₽, на витрине 100 ед. товара.',
    'store-kiosk'
  );

  return state;
}

function getStore(state, storeId) {
  return state.stores.find((s) => s.id === storeId) || null;
}

function validatePositiveInt(value, fieldLabel) {
  const num = Number(value);
  if (!Number.isInteger(num) || num <= 0) {
    return { ok: false, error: `${fieldLabel} должно быть целым положительным числом.` };
  }
  return { ok: true, value: num };
}

/**
 * Ручная или автоматическая закупка партии товара у поставщика.
 */
export function supplyProduct(state, { storeId, productId, qty, source = 'manual', ruleId = null, note = '' }) {
  const qtyCheck = validatePositiveInt(qty, 'Количество поставки');
  if (!qtyCheck.ok) {
    return { ok: false, code: 'INVALID_QTY', message: qtyCheck.error, state };
  }
  const amount = qtyCheck.value;
  const next = cloneState(state);
  const store = getStore(next, storeId);
  const product = getProductById(productId);

  if (!store) {
    return { ok: false, code: 'UNKNOWN_STORE', message: 'Выбранная торговая точка ещё не открыта.', state };
  }
  if (!product || !isUnlockedAtStage(product.unlockStage, next.stage)) {
    return { ok: false, code: 'LOCKED_PRODUCT', message: 'Этот товар пока недоступен на текущем этапе.', state };
  }

  const unitCost = getUnitSupplyCost(product, next.stage);
  const totalCost = unitCost * amount;

  if (totalCost > next.businessCash) {
    const deficit = totalCost - next.businessCash;
    return {
      ok: false,
      code: 'INSUFFICIENT_CASH',
      needed: totalCost,
      available: next.businessCash,
      deficit,
      unitCost,
      affordableQty: Math.floor(next.businessCash / unitCost),
      message: `Не хватает денег на заказ «${product.name}» (${amount} шт.): нужно ${totalCost} ₽, в кассе бизнеса ${next.businessCash} ₽ (недостаёт ${deficit} ₽). Касса не уходит в минус, заказ отменён.`,
      state,
    };
  }

  const stockBefore = store.inventory[product.id] || 0;
  const stockAfter = stockBefore + amount;
  store.inventory[product.id] = stockAfter;

  const discountLabel =
    STAGES[next.stage].wholesaleDiscountRate > 0 ? ' (опт −10%)' : '';
  const op = appendLedgerOperation(next, {
    type: 'supply',
    source,
    storeId: store.id,
    cashDelta: -totalCost,
    ruleId,
    items: [
      {
        productId: product.id,
        productName: product.name,
        qtyDelta: amount,
        unitPrice: unitCost,
        lineTotal: totalCost,
        stockBefore,
        stockAfter,
      },
    ],
    note:
      note ||
      `Поставка: ${product.name} × ${amount} шт. по ${unitCost} ₽${discountLabel}`,
  });

  next.lastAnimation = {
    kind: 'supply',
    storeId: store.id,
    productId: product.id,
    qty: amount,
    cashDelta: -totalCost,
    ts: Date.now(),
  };
  pushEvent(
    next,
    'supply',
    `${store.shortName}: поставка ${product.name} +${amount} шт. (−${totalCost} ₽).`,
    store.id
  );

  return {
    ok: true,
    operation: op,
    message: `Принята поставка «${product.name}» (+${amount} шт.) на сумму ${totalCost} ₽.`,
    state: next,
  };
}

/**
 * Продажа товара покупателю (ручная или симуляционная).
 * Нельзя продать товар, которого нет или меньше запрошенного количества.
 */
export function sellProduct(state, { storeId, productId, qty, source = 'manual', note = '' }) {
  const qtyCheck = validatePositiveInt(qty, 'Количество продажи');
  if (!qtyCheck.ok) {
    return { ok: false, code: 'INVALID_QTY', message: qtyCheck.error, state };
  }
  const amount = qtyCheck.value;
  const next = cloneState(state);
  const store = getStore(next, storeId);
  const product = getProductById(productId);

  if (!store) {
    return { ok: false, code: 'UNKNOWN_STORE', message: 'Выбранная торговая точка ещё не открыта.', state };
  }
  if (!product || !isUnlockedAtStage(product.unlockStage, next.stage)) {
    return { ok: false, code: 'LOCKED_PRODUCT', message: 'Этот товар недоступен на текущем этапе.', state };
  }

  const stockBefore = store.inventory[product.id] || 0;
  if (stockBefore <= 0) {
    return {
      ok: false,
      code: 'OUT_OF_STOCK',
      available: 0,
      requested: amount,
      message: `Нельзя продать «${product.name}» в точке «${store.shortName}»: остаток на полке 0 шт. Сначала примите поставку или перебросьте товар из другой точки.`,
      state,
    };
  }
  if (amount > stockBefore) {
    return {
      ok: false,
      code: 'INSUFFICIENT_STOCK',
      available: stockBefore,
      requested: amount,
      message: `Недостаточно товара «${product.name}» в точке «${store.shortName}»: запрошено ${amount} шт., на полке только ${stockBefore} шт.`,
      state,
    };
  }

  const unitPrice = store.prices[product.id] ?? product.defaultPrice;
  const lineTotal = unitPrice * amount;
  const stockAfter = stockBefore - amount;
  store.inventory[product.id] = stockAfter;

  const op = appendLedgerOperation(next, {
    type: 'sale',
    source,
    storeId: store.id,
    cashDelta: lineTotal,
    items: [
      {
        productId: product.id,
        productName: product.name,
        qtyDelta: -amount,
        unitPrice,
        lineTotal,
        stockBefore,
        stockAfter,
      },
    ],
    note: note || `Продажа: ${product.name} × ${amount} шт. по ${unitPrice} ₽`,
  });

  const isFairPrice = unitPrice <= Math.round(product.defaultPrice * 1.15);
  recordAdaptationSignals(
    next,
    [
      {
        storeId: store.id,
        productId: product.id,
        salesUnits: amount,
        fairPriceUnits: isFairPrice ? amount : 0,
      },
    ],
    next.day
  );

  next.lastAnimation = {
    kind: 'sale',
    storeId: store.id,
    productId: product.id,
    qty: amount,
    cashDelta: lineTotal,
    ts: Date.now(),
  };
  pushEvent(
    next,
    'sale',
    `${store.shortName}: продажа ${product.name} × ${amount} шт. (+${lineTotal} ₽).`,
    store.id
  );

  return {
    ok: true,
    operation: op,
    message: `Продано «${product.name}» (${amount} шт.) на сумму +${lineTotal} ₽.`,
    state: next,
  };
}

/**
 * Изменение розничной цены товара в конкретном магазине (открывается со 2 этапа «Магазин»).
 */
export function setRetailPrice(state, { storeId, productId, retailPrice }) {
  if (!STAGES[state.stage].allowsPriceEditing) {
    return {
      ok: false,
      code: 'STAGE_LOCKED',
      message: 'Управление ценами откроется на этапе «Магазин».',
      state,
    };
  }
  const priceCheck = validatePositiveInt(retailPrice, 'Розничная цена');
  if (!priceCheck.ok) {
    return { ok: false, code: 'INVALID_PRICE', message: priceCheck.error, state };
  }

  const next = cloneState(state);
  const store = getStore(next, storeId);
  const product = getProductById(productId);
  if (!store || !product || !isUnlockedAtStage(product.unlockStage, next.stage)) {
    return { ok: false, code: 'INVALID_TARGET', message: 'Магазин или товар не найдены.', state };
  }

  const boundedPrice = Math.min(product.maxPrice, Math.max(product.minPrice, priceCheck.value));
  store.prices[product.id] = boundedPrice;
  pushEvent(
    next,
    'info',
    `${store.shortName}: цена «${product.name}» изменена на ${boundedPrice} ₽.`,
    store.id
  );

  return {
    ok: true,
    price: boundedPrice,
    message: `Новая цена «${product.name}» в точке «${store.shortName}»: ${boundedPrice} ₽.`,
    state: next,
  };
}

/**
 * Межмагазинная переброска остатков (открывается на этапе «Торговая сеть»).
 * Проводится двумя парными записями (transfer_out и transfer_in) без изменения кассы.
 */
export function transferStock(state, { fromStoreId, toStoreId, productId, qty }) {
  if (!STAGES[state.stage].allowsNetworkTransfer) {
    return {
      ok: false,
      code: 'STAGE_LOCKED',
      message: 'Межмагазинная переброска остатков открывается на этапе «Торговая сеть».',
      state,
    };
  }
  if (fromStoreId === toStoreId) {
    return {
      ok: false,
      code: 'SAME_STORE',
      message: 'Выберите разные точки для перемещения товара.',
      state,
    };
  }
  const qtyCheck = validatePositiveInt(qty, 'Количество переброски');
  if (!qtyCheck.ok) {
    return { ok: false, code: 'INVALID_QTY', message: qtyCheck.error, state };
  }

  const next = cloneState(state);
  const fromStore = getStore(next, fromStoreId);
  const toStore = getStore(next, toStoreId);
  const product = getProductById(productId);
  if (!fromStore || !toStore || !product) {
    return { ok: false, code: 'INVALID_TARGET', message: 'Точка или товар не найдены.', state };
  }

  const available = fromStore.inventory[product.id] || 0;
  const amount = qtyCheck.value;
  if (available < amount) {
    return {
      ok: false,
      code: 'INSUFFICIENT_STOCK',
      message: `Нельзя перебросить ${amount} шт. «${product.name}» из «${fromStore.shortName}»: доступно только ${available} шт.`,
      state,
    };
  }

  const fromBefore = available;
  const fromAfter = fromBefore - amount;
  const toBefore = toStore.inventory[product.id] || 0;
  const toAfter = toBefore + amount;

  fromStore.inventory[product.id] = fromAfter;
  toStore.inventory[product.id] = toAfter;

  const opOut = appendLedgerOperation(next, {
    type: 'transfer_out',
    source: 'manual',
    storeId: fromStore.id,
    cashDelta: 0,
    items: [
      {
        productId: product.id,
        productName: product.name,
        qtyDelta: -amount,
        unitPrice: 0,
        lineTotal: 0,
        stockBefore: fromBefore,
        stockAfter: fromAfter,
      },
    ],
    note: `Переброска в «${toStore.shortName}»: ${product.name} −${amount} шт.`,
  });

  const opIn = appendLedgerOperation(next, {
    type: 'transfer_in',
    source: 'manual',
    storeId: toStore.id,
    cashDelta: 0,
    items: [
      {
        productId: product.id,
        productName: product.name,
        qtyDelta: amount,
        unitPrice: 0,
        lineTotal: 0,
        stockBefore: toBefore,
        stockAfter: toAfter,
      },
    ],
    note: `Поступление из «${fromStore.shortName}»: ${product.name} +${amount} шт.`,
  });

  pushEvent(
    next,
    'supply',
    `Логистика: ${product.name} × ${amount} шт. (${fromStore.shortName} → ${toStore.shortName}).`,
    toStore.id
  );

  return {
    ok: true,
    operations: [opOut, opIn],
    message: `Переброшено ${amount} шт. «${product.name}» из «${fromStore.shortName}» в «${toStore.shortName}».`,
    state: next,
  };
}

/**
 * Игрок забирает часть заработанных денег из кассы бизнеса себе.
 * Не смешивается с расходами бизнеса.
 */
export function withdrawOwnerCash(state, { amount, storeId = null, note = '' }) {
  const amountCheck = validatePositiveInt(amount, 'Сумма вывода');
  if (!amountCheck.ok) {
    return { ok: false, code: 'INVALID_AMOUNT', message: amountCheck.error, state };
  }
  const value = amountCheck.value;
  if (value > state.businessCash) {
    return {
      ok: false,
      code: 'INSUFFICIENT_CASH',
      message: `Нельзя забрать себе ${value} ₽: в кассе бизнеса только ${state.businessCash} ₽.`,
      state,
    };
  }

  const next = cloneState(state);
  const targetStoreId = storeId && getStore(next, storeId) ? storeId : next.stores[0].id;
  next.ownerCash += value;

  const op = appendLedgerOperation(next, {
    type: 'owner_withdrawal',
    source: 'manual',
    storeId: targetStoreId,
    cashDelta: -value,
    items: [],
    note: note || `Игрок забрал себе часть прибыли: ${value} ₽`,
  });

  pushEvent(next, 'owner', `Владелец забрал себе ${value} ₽. Личный доход: ${next.ownerCash} ₽.`);

  return {
    ok: true,
    operation: op,
    message: `Вы забрали себе ${value} ₽. Личный счёт игрока: ${next.ownerCash} ₽ (отдельно от кассы бизнеса).`,
    state: next,
  };
}

/**
 * Проверка условий перехода на следующий этап бизнеса.
 */
export function getProgressionStatus(state) {
  const currentStage = STAGES[state.stage];
  const nextStageId = currentStage.nextStageId;
  if (!nextStageId) {
    return {
      currentStage,
      nextStage: null,
      canUpgrade: false,
      checks: [],
    };
  }

  const nextStage = STAGES[nextStageId];
  const summary = summarizeOperations(state.ledger);
  const req = nextStage.requirements;

  const checks = [
    {
      id: 'revenue',
      label: `Накопленная выручка ≥ ${req.minTotalRevenue.toLocaleString('ru-RU')} ₽`,
      current: summary.revenue,
      target: req.minTotalRevenue,
      passed: summary.revenue >= req.minTotalRevenue,
    },
    {
      id: 'sales',
      label: `Проведено продаж ≥ ${req.minSaleOperations}`,
      current: summary.salesCount,
      target: req.minSaleOperations,
      passed: summary.salesCount >= req.minSaleOperations,
    },
    {
      id: 'cash',
      label: `Деньги в кассе бизнеса ≥ ${req.minCash.toLocaleString('ru-RU')} ₽`,
      current: state.businessCash,
      target: req.minCash,
      passed: state.businessCash >= req.minCash,
    },
  ];

  return {
    currentStage,
    nextStage,
    canUpgrade: checks.every((c) => c.passed),
    checks,
  };
}

/**
 * Переход на следующий этап бизнеса («Магазин» или «Торговая сеть»).
 */
export function upgradeBusinessStage(state) {
  const progress = getProgressionStatus(state);
  if (!progress.nextStage) {
    return {
      ok: false,
      code: 'MAX_STAGE',
      message: 'Достигнут максимальный этап — «Торговая сеть» уже работает на полную мощность.',
      state,
    };
  }
  if (!progress.canUpgrade) {
    const failed = progress.checks
      .filter((c) => !c.passed)
      .map((c) => c.label)
      .join('; ');
    return {
      ok: false,
      code: 'REQUIREMENTS_NOT_MET',
      message: `Условия перехода на этап «${progress.nextStage.name}» ещё не выполнены: ${failed}.`,
      state,
    };
  }

  const next = cloneState(state);
  const targetStage = progress.nextStage;
  const newStoreId = targetStage.id === 'shop' ? 'store-shop' : 'store-supermarket';
  const starterStockList =
    targetStage.id === 'shop' ? SHOP_STARTER_STOCK : SUPERMARKET_STARTER_STOCK;
  const storeMeta = getStoreMetaById(newStoreId);
  const newStore = createStoreRecord(storeMeta, targetStage.id);
  newStore.openedDay = next.day;

  next.stage = targetStage.id;
  next.stores.push(newStore);
  next.activeStoreId = newStore.id;

  const opExpansion = appendLedgerOperation(next, {
    type: 'expansion',
    source: 'manual',
    storeId: newStore.id,
    cashDelta: -targetStage.upgradeCost.expansionFee,
    items: [],
    note: `Открытие точки «${newStore.name}» и переход на этап «${targetStage.name}»`,
  });

  const supplyItems = [];
  let starterTotal = 0;
  for (const entry of starterStockList) {
    const product = getProductById(entry.productId);
    const unitCost = product.baseCost; // Фиксированный пакет запуска точки
    const lineTotal = unitCost * entry.qty;
    const stockBefore = newStore.inventory[product.id] || 0;
    const stockAfter = stockBefore + entry.qty;
    newStore.inventory[product.id] = stockAfter;
    starterTotal += lineTotal;
    supplyItems.push({
      productId: product.id,
      productName: product.name,
      qtyDelta: entry.qty,
      unitPrice: unitCost,
      lineTotal,
      stockBefore,
      stockAfter,
    });
  }

  const opSupply = appendLedgerOperation(next, {
    type: 'supply',
    source: 'system',
    storeId: newStore.id,
    cashDelta: -starterTotal,
    items: supplyItems,
    note: `Стартовая выкладка товаров при открытии «${newStore.shortName}»`,
  });

  next.lastAnimation = {
    kind: 'upgrade',
    storeId: newStore.id,
    stage: targetStage.id,
    ts: Date.now(),
  };
  pushEvent(
    next,
    'upgrade',
    `Новый этап: «${targetStage.name}»! Открыта точка «${newStore.name}».`,
    newStore.id
  );

  return {
    ok: true,
    stage: targetStage.id,
    operations: [opExpansion, opSupply],
    message: `Поздравляем! Бизнес вырос до этапа «${targetStage.name}». Открыта точка «${newStore.name}».`,
    state: next,
  };
}

/**
 * Добавление или обновление правила автоматизации автозаказа.
 */
export function upsertAutomationRule(state, ruleInput) {
  const stage = STAGES[state.stage];
  const next = cloneState(state);

  const isUpdate = Boolean(ruleInput.id);
  if (!isUpdate && next.automationRules.length >= stage.maxAutomationRules) {
    return {
      ok: false,
      code: 'RULE_LIMIT',
      message: `На этапе «${stage.name}» можно создать не более ${stage.maxAutomationRules} правил. Развивайте бизнес для увеличения лимита.`,
      state,
    };
  }

  const storeId = ruleInput.storeId || next.stores[0].id;
  if (storeId === 'all' && !stage.allowsNetworkRules) {
    return {
      ok: false,
      code: 'STAGE_LOCKED',
      message: 'Единые правила сразу для всех точек открываются на этапе «Торговая сеть».',
      state,
    };
  }
  if (storeId !== 'all' && !getStore(next, storeId)) {
    return { ok: false, code: 'UNKNOWN_STORE', message: 'Точка для правила не найдена.', state };
  }

  const product = getProductById(ruleInput.productId);
  if (!product || !isUnlockedAtStage(product.unlockStage, next.stage)) {
    return { ok: false, code: 'LOCKED_PRODUCT', message: 'Товар недоступен на текущем этапе.', state };
  }

  const threshold = Number(ruleInput.threshold);
  const orderQty = Number(ruleInput.orderQty);
  const minCashReserve = Number(ruleInput.minCashReserve ?? 0);

  if (!Number.isInteger(threshold) || threshold < 0) {
    return { ok: false, code: 'INVALID_RULE', message: 'Порог остатка должен быть целым числом ≥ 0.', state };
  }
  if (!Number.isInteger(orderQty) || orderQty <= 0) {
    return { ok: false, code: 'INVALID_RULE', message: 'Размер заказа должен быть целым числом > 0.', state };
  }
  if (!Number.isInteger(minCashReserve) || minCashReserve < 0) {
    return { ok: false, code: 'INVALID_RULE', message: 'Неснижаемый резерв кассы должен быть ≥ 0 ₽.', state };
  }

  if (isUpdate) {
    const existing = next.automationRules.find((r) => r.id === ruleInput.id);
    if (!existing) {
      return { ok: false, code: 'NOT_FOUND', message: 'Правило не найдено.', state };
    }
    existing.name = String(ruleInput.name || `Автозаказ: ${product.name}`).trim();
    existing.storeId = storeId;
    existing.productId = product.id;
    existing.threshold = threshold;
    existing.orderQty = orderQty;
    existing.minCashReserve = minCashReserve;
    existing.allowPartialOnLowCash = Boolean(ruleInput.allowPartialOnLowCash);
    existing.enabled = ruleInput.enabled ?? existing.enabled;
  } else {
    const seq = next.nextRuleSeq;
    next.nextRuleSeq += 1;
    next.automationRules.push({
      id: `RULE-${String(seq).padStart(2, '0')}`,
      name: String(ruleInput.name || `Автозаказ: ${product.name}`).trim(),
      storeId,
      productId: product.id,
      threshold,
      orderQty,
      minCashReserve,
      allowPartialOnLowCash: Boolean(ruleInput.allowPartialOnLowCash),
      enabled: true,
      triggerCount: 0,
      lastStatus: 'Ожидает проверки',
    });
  }

  return {
    ok: true,
    message: `Правило автоматизации для «${product.name}» сохранено.`,
    state: next,
  };
}

export function toggleAutomationRule(state, ruleId) {
  const next = cloneState(state);
  const rule = next.automationRules.find((r) => r.id === ruleId);
  if (!rule) return { ok: false, message: 'Правило не найдено.', state };
  rule.enabled = !rule.enabled;
  return {
    ok: true,
    message: `Правило «${rule.name}» ${rule.enabled ? 'включено' : 'отключено'}.`,
    state: next,
  };
}

export function deleteAutomationRule(state, ruleId) {
  const next = cloneState(state);
  next.automationRules = next.automationRules.filter((r) => r.id !== ruleId);
  return {
    ok: true,
    message: 'Правило автоматизации удалено.',
    state: next,
  };
}

/**
 * Проверяет и выполняет все активные правила автоматизации.
 * Фиксирует срабатывания, частичные закупки или отказы при нехватке денег.
 */
export function evaluateAutomationRules(state, { trigger = 'manual' } = {}) {
  let current = cloneState(state);
  const executions = [];

  for (let i = 0; i < current.automationRules.length; i += 1) {
    const rule = current.automationRules[i];
    if (!rule.enabled) continue;

    const product = getProductById(rule.productId);
    if (!product || !isUnlockedAtStage(product.unlockStage, current.stage)) continue;

    const targetStores =
      rule.storeId === 'all'
        ? current.stores
        : current.stores.filter((s) => s.id === rule.storeId);

    for (const store of targetStores) {
      const currentStock = store.inventory[product.id] || 0;
      if (currentStock > rule.threshold) continue;

      const unitCost = getUnitSupplyCost(product, current.stage);
      const fullCost = unitCost * rule.orderQty;
      const availableBudget = Math.max(0, current.businessCash - (rule.minCashReserve || 0));

      let orderQty = rule.orderQty;
      let status = 'executed';

      if (fullCost > availableBudget) {
        if (rule.allowPartialOnLowCash && availableBudget >= unitCost) {
          orderQty = Math.floor(availableBudget / unitCost);
          status = 'partial_cash';
        } else {
          status = 'rejected_cash';
        }
      }

      if (status === 'rejected_cash') {
        const logEntry = {
          id: `AUTO-${current.day}-${current.automationLog.length + 1}`,
          day: current.day,
          timeLabel: current.timeLabel,
          trigger,
          ruleId: rule.id,
          ruleName: rule.name,
          storeId: store.id,
          storeName: store.shortName,
          productId: product.id,
          productName: product.name,
          status: 'rejected_cash',
          stockBefore: currentStock,
          stockAfter: currentStock,
          orderedQty: 0,
          cashDelta: 0,
          operationId: null,
          explanation: `Сработал порог (остаток ${currentStock} ≤ ${rule.threshold}), но автозаказ ${rule.orderQty} шт. (${fullCost} ₽) отменён: доступно сверх резерва ${availableBudget} ₽.`,
        };
        current.automationLog.unshift(logEntry);
        current.automationRules[i].lastStatus = 'Отменено: нехватка денег';
        executions.push(logEntry);
        pushEvent(
          current,
          'warning',
          `Автозаказ «${product.name}» в ${store.shortName} отменён: не хватает денег.`,
          store.id
        );
        continue;
      }

      const res = supplyProduct(current, {
        storeId: store.id,
        productId: product.id,
        qty: orderQty,
        source: 'automation',
        ruleId: rule.id,
        note: `Автозаказ [${rule.id}] (${currentStock} ≤ ${rule.threshold}): ${product.name} × ${orderQty} шт.`,
      });

      if (res.ok) {
        current = res.state;
        const updatedRule = current.automationRules[i];
        updatedRule.triggerCount += 1;
        const newStock = current.stores.find((s) => s.id === store.id).inventory[product.id];
        const totalPaid = -res.operation.cashDelta;
        const logEntry = {
          id: `AUTO-${current.day}-${current.automationLog.length + 1}`,
          day: current.day,
          timeLabel: current.timeLabel,
          trigger,
          ruleId: rule.id,
          ruleName: rule.name,
          storeId: store.id,
          storeName: store.shortName,
          productId: product.id,
          productName: product.name,
          status,
          stockBefore: currentStock,
          stockAfter: newStock,
          orderedQty: orderQty,
          cashDelta: res.operation.cashDelta,
          operationId: res.operation.id,
          explanation:
            status === 'partial_cash'
              ? `Частичный автозаказ (остаток ${currentStock} ≤ ${rule.threshold}): куплено ${orderQty} из ${rule.orderQty} шт. на ${totalPaid} ₽ из-за бюджета (${availableBudget} ₽). Остаток стал ${newStock} шт.`
              : `Автозаказ сработал (остаток ${currentStock} ≤ ${rule.threshold}): закуплено ${orderQty} шт. за ${totalPaid} ₽ (${res.operation.id}). Остаток стал ${newStock} шт.`,
        };
        current.automationLog.unshift(logEntry);
        updatedRule.lastStatus =
          status === 'partial_cash'
            ? `Частично (${orderQty} шт.)`
            : `Выполнено (${res.operation.id})`;
        executions.push(logEntry);
      }
    }
  }

  if (current.automationLog.length > 100) {
    current.automationLog.length = 100;
  }

  return {
    ok: true,
    executions,
    message:
      executions.length > 0
        ? `Проверка автоматизации: обработано событий — ${executions.length}.`
        : 'Правила проверены: остатки выше порогов, заказы не требуются.',
    state: current,
  };
}

function settleEndOfDayRent(state) {
  for (const store of state.stores) {
    const rent = store.dailyRent;
    if (state.businessCash >= rent) {
      appendLedgerOperation(state, {
        type: 'expense',
        source: 'system',
        storeId: store.id,
        cashDelta: -rent,
        items: [],
        note: `Ежедневная аренда и коммунальные расходы: «${store.shortName}»`,
      });
    } else if (state.businessCash > 0) {
      const paid = state.businessCash;
      const shortfall = rent - paid;
      state.rentArrears += shortfall;
      appendLedgerOperation(state, {
        type: 'expense',
        source: 'system',
        storeId: store.id,
        cashDelta: -paid,
        items: [],
        note: `Частичная оплата аренды «${store.shortName}»: списано ${paid} ₽, не хватило ${shortfall} ₽`,
      });
      pushEvent(
        state,
        'warning',
        `${store.shortName}: не хватило ${shortfall} ₽ на аренду (списан остаток кассы ${paid} ₽).`,
        store.id
      );
    } else {
      state.rentArrears += rent;
      pushEvent(
        state,
        'warning',
        `${store.shortName}: в кассе 0 ₽, аренда ${rent} ₽ не списана (зафиксирована задолженность).`,
        store.id
      );
    }
  }
}

function getTrafficMultiplier(trafficMode) {
  if (trafficMode === 'quiet') return 0.75;
  if (trafficMode === 'rush') return 1.4;
  return 1.0;
}

/**
 * Симулирует одну волну покупателей по всем открытым точкам.
 */
export function simulateCustomerWave(state, { trafficMode = 'normal', seed = null, skipRent = false } = {}) {
  let next = cloneState(state);
  const usedSeed =
    seed !== null
      ? Number(seed)
      : (next.seed + next.day * 97 + next.waveIndex * 31 + next.rngCounter * 13) >>> 0;
  next.rngCounter += 1;

  const rng = createRng(usedSeed);
  const unlockedProducts = getUnlockedProducts(next.stage);
  const trafficMul = getTrafficMultiplier(trafficMode);
  const signals = [];

  let totalWaveCustomers = 0;
  let totalWaveUnits = 0;
  let totalWaveRevenue = 0;
  let totalWaveStockouts = 0;

  next.timeLabel = WAVE_SLOTS[next.waveIndex] || '19:30';

  for (const store of next.stores) {
    const storeMeta = getStoreMetaById(store.id);
    const dailyTarget = rng.int(storeMeta.trafficMin, storeMeta.trafficMax) * trafficMul;
    const waveVisitors = Math.max(2, Math.round(dailyTarget / 4));
    totalWaveCustomers += waveVisitors;

    const weightedProducts = unlockedProducts.map((product) => {
      const currentPrice = store.prices[product.id] ?? product.defaultPrice;
      const elasticity = computePriceElasticity(currentPrice, product.defaultPrice);
      const adp =
        next.adaptation?.byStoreProduct?.[store.id]?.[product.id] ||
        createDefaultProductAdaptation();
      const adpFactor = next.adaptation?.enabled === false ? 1.0 : adp.demandMultiplier;
      const weight = Math.max(0.05, product.baseDemand * storeMeta.formatFactor * elasticity * adpFactor);
      return {
        item: product,
        weight,
      };
    });

    for (let v = 0; v < waveVisitors; v += 1) {
      const basketSlots = rng.next() < 0.28 ? 2 : 1;
      const basketItems = [];
      let basketTotal = 0;
      const pickedInBasket = new Set();

      for (let slot = 0; slot < basketSlots; slot += 1) {
        const product = rng.pickWeighted(weightedProducts);
        if (!product || pickedInBasket.has(product.id)) continue;
        pickedInBasket.add(product.id);

        const currentPrice = store.prices[product.id] ?? product.defaultPrice;
        const priceRatio = currentPrice / product.defaultPrice;
        if (priceRatio > 1.25 && rng.next() < Math.min(0.65, (priceRatio - 1.2) * 0.9)) {
          signals.push({
            storeId: store.id,
            productId: product.id,
            highPriceSkips: 1,
          });
          continue;
        }

        const wantedQty = rng.next() < 0.16 ? 2 : 1;
        const stockBefore = store.inventory[product.id] || 0;
        if (stockBefore <= 0) {
          totalWaveStockouts += 1;
          signals.push({
            storeId: store.id,
            productId: product.id,
            stockoutHits: 1,
          });
          continue;
        }

        const soldQty = Math.min(stockBefore, wantedQty);
        if (soldQty < wantedQty) {
          totalWaveStockouts += 1;
          signals.push({
            storeId: store.id,
            productId: product.id,
            stockoutHits: 1,
          });
        }

        const stockAfter = stockBefore - soldQty;
        store.inventory[product.id] = stockAfter;
        const lineTotal = currentPrice * soldQty;
        basketTotal += lineTotal;
        totalWaveUnits += soldQty;

        basketItems.push({
          productId: product.id,
          productName: product.name,
          qtyDelta: -soldQty,
          unitPrice: currentPrice,
          lineTotal,
          stockBefore,
          stockAfter,
        });

        const isFairPrice = currentPrice <= Math.round(product.defaultPrice * 1.15);
        signals.push({
          storeId: store.id,
          productId: product.id,
          salesUnits: soldQty,
          fairPriceUnits: isFairPrice ? soldQty : 0,
        });
      }

      if (basketItems.length > 0) {
        totalWaveRevenue += basketTotal;
        const summaryLabel = basketItems
          .map((i) => `${i.productName} × ${Math.abs(i.qtyDelta)}`)
          .join(', ');
        appendLedgerOperation(next, {
          type: 'sale',
          source: 'simulation',
          storeId: store.id,
          cashDelta: basketTotal,
          items: basketItems,
          note: `Чек покупателя: ${summaryLabel}`,
        });
      }
    }
  }

  recordAdaptationSignals(next, signals, next.day);

  const autoResult = evaluateAutomationRules(next, { trigger: 'after_wave' });
  next = autoResult.state;

  let dayFinished = false;
  if (next.waveIndex >= WAVE_SLOTS.length - 1) {
    if (!skipRent) {
      settleEndOfDayRent(next);
    }
    next.day += 1;
    next.waveIndex = 0;
    next.timeLabel = '08:00';
    dayFinished = true;
  } else {
    next.waveIndex += 1;
    next.timeLabel = WAVE_SLOTS[next.waveIndex];
  }

  next.lastAnimation = {
    kind: totalWaveStockouts > 0 && totalWaveUnits === 0 ? 'stockout' : 'wave',
    customers: totalWaveCustomers,
    unitsSold: totalWaveUnits,
    revenue: totalWaveRevenue,
    stockouts: totalWaveStockouts,
    ts: Date.now(),
  };

  pushEvent(
    next,
    totalWaveStockouts > 0 && totalWaveUnits === 0 ? 'warning' : 'sale',
    `Волна покупателей: пришло ${totalWaveCustomers}, куплено ${totalWaveUnits} шт. (+${totalWaveRevenue} ₽)${
      totalWaveStockouts > 0 ? `, отказов из-за пустых полок: ${totalWaveStockouts}` : ''
    }.`
  );

  return {
    ok: true,
    waveStats: {
      customers: totalWaveCustomers,
      unitsSold: totalWaveUnits,
      revenue: totalWaveRevenue,
      stockouts: totalWaveStockouts,
      automationEvents: autoResult.executions.length,
      dayFinished,
    },
    message: `Поток покупателей: ${totalWaveUnits} шт. продано на +${totalWaveRevenue} ₽${
      totalWaveStockouts > 0 ? ` (упущено из-за дефицита: ${totalWaveStockouts})` : ''
    }.`,
    state: next,
  };
}

/**
 * Проживает N полных игровых дней (по 4 волны + аренда в конце каждого дня).
 */
export function simulateDays(state, { days = 1, trafficMode = 'normal', seed = null } = {}) {
  const daysCheck = validatePositiveInt(days, 'Число дней');
  if (!daysCheck.ok) {
    return { ok: false, message: daysCheck.error, state };
  }
  const count = Math.min(30, daysCheck.value);
  let current = cloneState(state);

  const startDay = current.day;
  const startOpSeq = current.nextOperationSeq;
  let totalUnitsSold = 0;
  let totalRevenue = 0;
  let totalStockouts = 0;
  let totalAutoEvents = 0;

  for (let d = 0; d < count; d += 1) {
    const wavesRemainingInDay = WAVE_SLOTS.length - current.waveIndex;
    for (let w = 0; w < wavesRemainingInDay; w += 1) {
      const waveSeed =
        seed !== null ? Number(seed) + d * 100 + w : null;
      const res = simulateCustomerWave(current, { trafficMode, seed: waveSeed });
      current = res.state;
      totalUnitsSold += res.waveStats.unitsSold;
      totalRevenue += res.waveStats.revenue;
      totalStockouts += res.waveStats.stockouts;
      totalAutoEvents += res.waveStats.automationEvents;
    }
  }

  const createdOps = current.nextOperationSeq - startOpSeq;

  return {
    ok: true,
    summary: {
      daysSimulated: count,
      startDay,
      endDay: current.day,
      createdOperations: createdOps,
      unitsSold: totalUnitsSold,
      revenue: totalRevenue,
      stockouts: totalStockouts,
      automationEvents: totalAutoEvents,
    },
    message: `Прожито дней: ${count}. Создано операций: ${createdOps}, продано ${totalUnitsSold} шт. (+${totalRevenue} ₽).`,
    state: current,
  };
}

/**
 * Сбрасывает только параметры и историю сигналов адаптации (1.00×),
 * сохраняя деньги, магазины, остатки и весь журнал операций.
 */
export function resetAdaptationOnly(state) {
  const next = cloneState(state);
  resetAdaptationParams(next.adaptation, next.day);
  pushEvent(
    next,
    'info',
    'Параметры адаптации сброшены к 1.00×. Проведённые операции и балансы не изменились.'
  );
  return {
    ok: true,
    message: 'Адаптация сброшена к базовому множителю 1.00×. История операций, касса и остатки не затронуты.',
    state: next,
  };
}

export function setActiveStore(state, storeId) {
  if (storeId !== 'all' && !getStore(state, storeId)) {
    return state;
  }
  const next = cloneState(state);
  next.activeStoreId = storeId;
  return next;
}

export { reconcileLedger };
