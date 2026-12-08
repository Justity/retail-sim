/**
 * Журнал операций, фильтрация, итоги за период и строгая математическая сверка.
 */

import { getProductById, getStoreMetaById } from './catalog.mjs';

export const OPERATION_TYPE_LABELS = {
  capital_in: 'Стартовый капитал',
  supply: 'Поставка товара',
  sale: 'Продажа',
  expense: 'Аренда и обслуживание',
  expansion: 'Открытие новой точки',
  owner_withdrawal: 'Изъятие прибыли игроком',
  transfer_out: 'Переброска (списание)',
  transfer_in: 'Переброска (приход)',
};

export const OPERATION_SOURCE_LABELS = {
  system: 'Система',
  manual: 'Игрок',
  automation: 'Автозаказ',
  simulation: 'Поток покупателей',
};

export function formatOpId(seq) {
  return `OP-${String(seq).padStart(4, '0')}`;
}

export function appendLedgerOperation(state, payload) {
  const seq = state.nextOperationSeq;
  state.nextOperationSeq += 1;

  const cashBefore = state.businessCash;
  const cashDelta = Math.trunc(payload.cashDelta || 0);
  const cashAfter = cashBefore + cashDelta;

  if (cashAfter < 0) {
    throw new Error(`Отрицательный баланс кассы недопустим: ${cashBefore} + ${cashDelta}`);
  }

  state.businessCash = cashAfter;

  const items = (payload.items || []).map((item) => ({
    productId: item.productId,
    productName: item.productName || getProductById(item.productId)?.name || item.productId,
    qtyDelta: Math.trunc(item.qtyDelta),
    unitPrice: Math.trunc(item.unitPrice || 0),
    lineTotal: Math.trunc(item.lineTotal || 0),
    stockBefore: Math.trunc(item.stockBefore || 0),
    stockAfter: Math.trunc(item.stockAfter || 0),
  }));

  const totalUnits = items.reduce((acc, item) => acc + Math.abs(item.qtyDelta), 0);
  const storeMeta = getStoreMetaById(payload.storeId);

  const record = {
    seq,
    id: formatOpId(seq),
    day: payload.day ?? state.day,
    timeLabel: payload.timeLabel ?? state.timeLabel,
    storeId: payload.storeId,
    storeName: payload.storeName || storeMeta?.shortName || payload.storeId,
    type: payload.type,
    typeLabel: OPERATION_TYPE_LABELS[payload.type] || payload.type,
    source: payload.source || 'manual',
    sourceLabel: OPERATION_SOURCE_LABELS[payload.source || 'manual'] || payload.source,
    items,
    totalUnits,
    cashBefore,
    cashDelta,
    cashAfter,
    note: payload.note || '',
    ruleId: payload.ruleId || null,
  };

  state.ledger.push(record);
  return record;
}

/**
 * Рассчитывает сводные финансовые показатели по набору операций.
 * Деньги, которые игрок забрал себе, учитываются отдельно и не смешиваются с расходами бизнеса.
 */
export function summarizeOperations(operations) {
  let initialCapital = 0;
  let revenue = 0;
  let supplyCost = 0;
  let operatingExpense = 0;
  let expansionCost = 0;
  let ownerWithdrawn = 0;
  let netCashDelta = 0;
  let unitsSupplied = 0;
  let unitsSold = 0;
  let salesCount = 0;
  let supplyCount = 0;

  for (const op of operations) {
    netCashDelta += op.cashDelta;
    if (op.type === 'capital_in') {
      initialCapital += op.cashDelta;
    } else if (op.type === 'sale') {
      revenue += op.cashDelta;
      salesCount += 1;
      for (const item of op.items) {
        unitsSold += Math.abs(item.qtyDelta);
      }
    } else if (op.type === 'supply') {
      supplyCost += -op.cashDelta;
      supplyCount += 1;
      for (const item of op.items) {
        unitsSupplied += item.qtyDelta;
      }
    } else if (op.type === 'expense') {
      operatingExpense += -op.cashDelta;
    } else if (op.type === 'expansion') {
      expansionCost += -op.cashDelta;
    } else if (op.type === 'owner_withdrawal') {
      ownerWithdrawn += -op.cashDelta;
    }
  }

  const businessExpenses = supplyCost + operatingExpense + expansionCost;
  const netOperatingResult = revenue - businessExpenses;

  return {
    operationCount: operations.length,
    salesCount,
    supplyCount,
    initialCapital,
    revenue,
    supplyCost,
    operatingExpense,
    expansionCost,
    businessExpenses,
    netOperatingResult,
    ownerWithdrawn,
    netCashDelta,
    unitsSupplied,
    unitsSold,
  };
}

/**
 * Фильтрация журнала операций.
 */
export function filterOperations(ledger, filters = {}) {
  const {
    storeId = 'all',
    type = 'all',
    source = 'all',
    productId = 'all',
    dayFrom = null,
    dayTo = null,
    query = '',
  } = filters;

  const q = String(query || '').trim().toLowerCase();

  return ledger.filter((op) => {
    if (storeId && storeId !== 'all' && op.storeId !== storeId) return false;
    if (type && type !== 'all' && op.type !== type) return false;
    if (source && source !== 'all' && op.source !== source) return false;
    if (productId && productId !== 'all') {
      const hasProduct = op.items.some((item) => item.productId === productId);
      if (!hasProduct) return false;
    }
    if (dayFrom !== null && dayFrom !== '' && op.day < Number(dayFrom)) return false;
    if (dayTo !== null && dayTo !== '' && op.day > Number(dayTo)) return false;
    if (q) {
      const haystack = [
        op.id,
        op.storeName,
        op.typeLabel,
        op.sourceLabel,
        op.note,
        ...op.items.map((i) => i.productName),
      ]
        .join(' ')
        .toLowerCase();
      if (!haystack.includes(q)) return false;
    }
    return true;
  });
}

/**
 * Полная бухгалтерская и складская сверка состояния с журналом операций.
 */
export function reconcileLedger(state) {
  const summary = summarizeOperations(state.ledger);
  const expectedBusinessCash =
    summary.initialCapital +
    summary.revenue -
    summary.businessExpenses -
    summary.ownerWithdrawn;

  const cashDiscrepancy = state.businessCash - expectedBusinessCash;
  const ownerDiscrepancy = state.ownerCash - summary.ownerWithdrawn;

  const ledgerInventory = {};
  for (const store of state.stores) {
    ledgerInventory[store.id] = {};
  }

  for (const op of state.ledger) {
    if (!ledgerInventory[op.storeId]) {
      ledgerInventory[op.storeId] = {};
    }
    for (const item of op.items) {
      ledgerInventory[op.storeId][item.productId] =
        (ledgerInventory[op.storeId][item.productId] || 0) + item.qtyDelta;
    }
  }

  let stockDiscrepancy = 0;
  const stockChecks = [];
  for (const store of state.stores) {
    const productIds = new Set([
      ...Object.keys(store.inventory || {}),
      ...Object.keys(ledgerInventory[store.id] || {}),
    ]);
    for (const productId of productIds) {
      const actual = store.inventory[productId] || 0;
      const fromLedger = ledgerInventory[store.id][productId] || 0;
      const diff = actual - fromLedger;
      if (diff !== 0) {
        stockDiscrepancy += Math.abs(diff);
        stockChecks.push({
          storeId: store.id,
          productId,
          actual,
          fromLedger,
          diff,
        });
      }
    }
  }

  return {
    ...summary,
    actualBusinessCash: state.businessCash,
    expectedBusinessCash,
    cashDiscrepancy,
    actualOwnerCash: state.ownerCash,
    ownerDiscrepancy,
    stockDiscrepancy,
    stockMismatches: stockChecks,
    isBalanced:
      cashDiscrepancy === 0 && ownerDiscrepancy === 0 && stockDiscrepancy === 0,
  };
}
