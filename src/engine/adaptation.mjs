/**
 * Система адаптации спроса по накопленным сигналам продаж, дефицитов и отказов из-за цены.
 * Строго соблюдает причинность: меняет только будущий спрос, никогда не переписывает историю операций.
 */

import {
  PRODUCTS,
  STORES,
  getProductById,
  getStoreMetaById,
  getUnlockedProducts,
} from './catalog.mjs';

export const ADAPTATION_BOUNDS = {
  min: 0.55,
  max: 1.85,
  initial: 1.0,
};

export function createDefaultProductAdaptation() {
  return {
    demandMultiplier: ADAPTATION_BOUNDS.initial,
    observedSalesUnits: 0,
    fairPriceUnits: 0,
    observedStockoutHits: 0,
    observedHighPriceSkips: 0,
    lastDelta: 0,
    reason: 'Базовый спрос (1.00×)',
  };
}

export function createInitialAdaptationState() {
  const byStoreProduct = {};
  for (const store of STORES) {
    byStoreProduct[store.id] = {};
    for (const product of PRODUCTS) {
      byStoreProduct[store.id][product.id] = createDefaultProductAdaptation();
    }
  }
  return {
    enabled: true,
    resetCount: 0,
    lastUpdatedDay: 1,
    lastResetAt: null,
    history: [],
    byStoreProduct,
  };
}

export function clampMultiplier(value) {
  const bounded = Math.min(ADAPTATION_BOUNDS.max, Math.max(ADAPTATION_BOUNDS.min, value));
  return Math.round(bounded * 100) / 100;
}

export function computePriceElasticity(currentPrice, defaultPrice) {
  if (!defaultPrice || defaultPrice <= 0) return 1.0;
  const ratio = currentPrice / defaultPrice;
  if (ratio <= 1.0) {
    // Небольшой рост спроса при скидке (до +35%), без взрывного перекоса
    return Math.min(1.35, 1 + (1 - ratio) * 0.85);
  }
  // При завышении цены спрос заметно снижается
  return Math.max(0.25, Math.pow(1 / ratio, 1.55));
}

function buildReasonText(rec, nextMultiplier, prevMultiplier) {
  const parts = [];
  if (rec.observedSalesUnits > 0) {
    parts.push(`продажи ${rec.observedSalesUnits} шт.`);
  }
  if (rec.fairPriceUnits > 0) {
    parts.push(`по честной цене ${rec.fairPriceUnits} шт.`);
  }
  if (rec.observedStockoutHits > 0) {
    parts.push(`дефицит ${rec.observedStockoutHits} раз`);
  }
  if (rec.observedHighPriceSkips > 0) {
    parts.push(`отказы из-за высокой цены ${rec.observedHighPriceSkips} раз`);
  }
  if (parts.length === 0) {
    return 'Базовый спрос (1.00×)';
  }
  const delta = Math.round((nextMultiplier - prevMultiplier) * 100) / 100;
  const trendLabel =
    nextMultiplier > 1.04
      ? 'рост интереса'
      : nextMultiplier < 0.96
        ? 'охлаждение спроса'
        : 'стабильный спрос';
  const deltaNote =
    Math.abs(delta) >= 0.01 ? ` (${delta > 0 ? '+' : ''}${delta.toFixed(2)}×)` : '';
  return `${trendLabel}${deltaNote}: ${parts.join(', ')}`;
}

export function computeMultiplierForRecord(rec, storeMeta) {
  const baseline = (storeMeta?.baselineUnitsPerDay || 10) * 2;
  const popularityBoost =
    0.65 * (rec.observedSalesUnits / (rec.observedSalesUnits + 2 * baseline));
  const fairPriceBoost =
    0.2 * (rec.fairPriceUnits / (rec.fairPriceUnits + 2.5 * baseline));
  const stockoutPenalty =
    -0.45 * (rec.observedStockoutHits / (rec.observedStockoutHits + 4));
  const overpricePenalty =
    -0.4 * (rec.observedHighPriceSkips / (rec.observedHighPriceSkips + 4));

  const raw = 1.0 + popularityBoost + fairPriceBoost + stockoutPenalty + overpricePenalty;
  return clampMultiplier(raw);
}

/**
 * Обновляет счётчики сигналов и пересчитывает множители адаптации.
 * Не затрагивает журнал операций, деньги или склад.
 */
export function recordAdaptationSignals(state, signals, day) {
  if (!signals || signals.length === 0) return state.adaptation;
  const adaptation = state.adaptation;

  const touched = new Set();
  for (const sig of signals) {
    if (!sig || !sig.storeId || !sig.productId) continue;
    const storeMap = adaptation.byStoreProduct[sig.storeId];
    if (!storeMap) continue;
    if (!storeMap[sig.productId]) {
      storeMap[sig.productId] = createDefaultProductAdaptation();
    }
    const rec = storeMap[sig.productId];
    if (sig.salesUnits) rec.observedSalesUnits += sig.salesUnits;
    if (sig.fairPriceUnits) rec.fairPriceUnits += sig.fairPriceUnits;
    if (sig.stockoutHits) rec.observedStockoutHits += sig.stockoutHits;
    if (sig.highPriceSkips) rec.observedHighPriceSkips += sig.highPriceSkips;
    touched.add(`${sig.storeId}::${sig.productId}`);
  }

  for (const key of touched) {
    const [storeId, productId] = key.split('::');
    const storeMeta = getStoreMetaById(storeId);
    const product = getProductById(productId);
    const rec = adaptation.byStoreProduct[storeId][productId];
    const prev = rec.demandMultiplier;
    const next = computeMultiplierForRecord(rec, storeMeta);
    const delta = Math.round((next - prev) * 100) / 100;
    rec.demandMultiplier = next;
    rec.lastDelta = delta;
    rec.reason = buildReasonText(rec, next, prev);

    if (Math.abs(delta) >= 0.02) {
      adaptation.history.unshift({
        id: `ADP-${day}-${adaptation.history.length + 1}`,
        day,
        storeId,
        storeName: storeMeta?.shortName || storeId,
        productId,
        productName: product?.name || productId,
        prevMultiplier: prev,
        nextMultiplier: next,
        delta,
        reason: rec.reason,
      });
      if (adaptation.history.length > 60) {
        adaptation.history.length = 60;
      }
    }
  }

  adaptation.lastUpdatedDay = day;
  return adaptation;
}

/**
 * Сбрасывает только параметры и сигналы адаптации к 1.00×.
 * Операции, касса, личный доход и остатки остаются полностью неизменными.
 */
export function resetAdaptationParams(adaptation, day) {
  for (const store of STORES) {
    if (!adaptation.byStoreProduct[store.id]) {
      adaptation.byStoreProduct[store.id] = {};
    }
    for (const product of PRODUCTS) {
      adaptation.byStoreProduct[store.id][product.id] = createDefaultProductAdaptation();
    }
  }
  adaptation.resetCount = (adaptation.resetCount || 0) + 1;
  adaptation.lastResetAt = new Date().toISOString();
  adaptation.lastUpdatedDay = day;
  adaptation.history.unshift({
    id: `ADP-RESET-${adaptation.resetCount}`,
    day,
    storeId: 'all',
    storeName: 'Вся сеть',
    productId: 'all',
    productName: 'Все товары',
    prevMultiplier: null,
    nextMultiplier: 1.0,
    delta: 0,
    reason: `Сброс адаптации к базовому спросу 1.00× (история операций не менялась)`,
  });
  if (adaptation.history.length > 60) {
    adaptation.history.length = 60;
  }
  return adaptation;
}

/**
 * Рассчитывает прогноз будущего спроса (с адаптацией и без неё) для наглядной проверки причинности.
 */
export function getDemandForecast(state, storeId) {
  const store = state.stores.find((s) => s.id === storeId);
  const storeMeta = getStoreMetaById(storeId);
  if (!store || !storeMeta) return [];

  const unlocked = getUnlockedProducts(state.stage);
  const avgDailyVisits = (storeMeta.trafficMin + storeMeta.trafficMax) / 2;

  const rows = unlocked.map((product) => {
    const currentPrice = store.prices[product.id] ?? product.defaultPrice;
    const elasticity = computePriceElasticity(currentPrice, product.defaultPrice);
    const adp =
      state.adaptation?.byStoreProduct?.[storeId]?.[product.id] ||
      createDefaultProductAdaptation();
    const effectiveMultiplier = state.adaptation?.enabled === false ? 1.0 : adp.demandMultiplier;

    const baselineWeight = product.baseDemand * storeMeta.formatFactor * elasticity;
    const adaptedWeight = baselineWeight * effectiveMultiplier;

    return {
      productId: product.id,
      productName: product.name,
      icon: product.icon,
      currentPrice,
      defaultPrice: product.defaultPrice,
      stock: store.inventory[product.id] || 0,
      demandMultiplier: effectiveMultiplier,
      baselineWeight,
      adaptedWeight,
      adp,
    };
  });

  const sumBaseline = rows.reduce((acc, r) => acc + r.baselineWeight, 0) || 1;
  const sumAdapted = rows.reduce((acc, r) => acc + r.adaptedWeight, 0) || 1;

  return rows.map((row) => {
    const baselineSharePct = Math.round((row.baselineWeight / sumBaseline) * 1000) / 10;
    const adaptedSharePct = Math.round((row.adaptedWeight / sumAdapted) * 1000) / 10;
    const expectedUnitsBaseline =
      Math.round((row.baselineWeight / sumBaseline) * avgDailyVisits * 1.15 * 10) / 10;
    const expectedUnitsAdapted =
      Math.round((row.adaptedWeight / sumAdapted) * avgDailyVisits * 1.15 * row.demandMultiplier * 10) /
      10;

    return {
      ...row,
      baselineSharePct,
      adaptedSharePct,
      shareDeltaPct: Math.round((adaptedSharePct - baselineSharePct) * 10) / 10,
      expectedUnitsBaseline,
      expectedUnitsAdapted,
    };
  });
}
