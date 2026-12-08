import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createInitialGameState,
  supplyProduct,
  sellProduct,
  setRetailPrice,
  transferStock,
  withdrawOwnerCash,
  getProgressionStatus,
  upgradeBusinessStage,
  upsertAutomationRule,
  evaluateAutomationRules,
  simulateCustomerWave,
  simulateDays,
  resetAdaptationOnly,
  reconcileLedger,
} from '../src/engine/simulation.mjs';
import { getDemandForecast } from '../src/engine/adaptation.mjs';
import { filterOperations, summarizeOperations } from '../src/engine/ledger.mjs';
import { serializeState, deserializeState, loadSavedState, saveGameState, resetSavedProgress } from '../src/engine/storage.mjs';

test('1. Стартовое состояние сходится с журналом до рубля и штуки', () => {
  const state = createInitialGameState();
  assert.equal(state.stage, 'kiosk');
  assert.equal(state.businessCash, 12000);
  assert.equal(state.ownerCash, 0);
  assert.equal(state.stores.length, 1);
  assert.equal(state.ledger.length, 2);

  const check = reconcileLedger(state);
  assert.equal(check.isBalanced, true);
  assert.equal(check.cashDiscrepancy, 0);
  assert.equal(check.ownerDiscrepancy, 0);
  assert.equal(check.stockDiscrepancy, 0);
  assert.equal(check.initialCapital, 15000);
  assert.equal(check.supplyCost, 3000);
  assert.equal(check.netOperatingResult, -3000);
});

test('2. Ручная поставка увеличивает запас и уменьшает кассу, продажа — наоборот', () => {
  let state = createInitialGameState();

  const sup = supplyProduct(state, { storeId: 'store-kiosk', productId: 'coffee', qty: 10 });
  assert.equal(sup.ok, true);
  state = sup.state;
  assert.equal(state.stores[0].inventory.coffee, 35);
  assert.equal(state.businessCash, 11600); // 12000 - 10*40

  const sale = sellProduct(state, { storeId: 'store-kiosk', productId: 'coffee', qty: 5 });
  assert.equal(sale.ok, true);
  state = sale.state;
  assert.equal(state.stores[0].inventory.coffee, 30);
  assert.equal(state.businessCash, 12125); // 11600 + 5*105

  const check = reconcileLedger(state);
  assert.equal(check.isBalanced, true);
  assert.equal(check.revenue, 525);
});

test('3. Нельзя продать товар, которого нет или больше остатка', () => {
  let state = createInitialGameState();

  // Попытка продать больше остатка (25 шт. кофе в наличии)
  const overSell = sellProduct(state, { storeId: 'store-kiosk', productId: 'coffee', qty: 30 });
  assert.equal(overSell.ok, false);
  assert.equal(overSell.code, 'INSUFFICIENT_STOCK');
  assert.equal(overSell.state.businessCash, 12000);

  // Доводим остаток батончиков до 0 и проверяем запрет продажи при 0 шт.
  const clearSnack = sellProduct(state, { storeId: 'store-kiosk', productId: 'snack', qty: 20 });
  assert.equal(clearSnack.ok, true);
  state = clearSnack.state;
  assert.equal(state.stores[0].inventory.snack, 0);

  const zeroSell = sellProduct(state, { storeId: 'store-kiosk', productId: 'snack', qty: 1 });
  assert.equal(zeroSell.ok, false);
  assert.equal(zeroSell.code, 'OUT_OF_STOCK');
  assert.equal(state.stores[0].inventory.snack, 0);
  assert.equal(reconcileLedger(state).isBalanced, true);
});

test('4. Нехватка денег блокирует ручную закупку и корректно обрабатывается автозаказом', () => {
  let state = createInitialGameState();

  // Пытаемся заказать 500 кофе на 20 000 ₽ при кассе 12 000 ₽
  const failedManual = supplyProduct(state, { storeId: 'store-kiosk', productId: 'coffee', qty: 500 });
  assert.equal(failedManual.ok, false);
  assert.equal(failedManual.code, 'INSUFFICIENT_CASH');
  assert.equal(failedManual.deficit, 8000);
  assert.equal(failedManual.state.businessCash, 12000);

  // Создаём строгое правило с крупным резервом кассы, чтобы проверить отказ автозаказа при нехватке денег
  const ruleRes = upsertAutomationRule(state, {
    name: 'Жёсткий автозаказ воды',
    storeId: 'store-kiosk',
    productId: 'water',
    threshold: 30,
    orderQty: 10,
    minCashReserve: 11900, // доступно сверх резерва только 100 ₽, а нужно 200 ₽
    allowPartialOnLowCash: false,
  });
  assert.equal(ruleRes.ok, true);
  state = ruleRes.state;

  const evalRejected = evaluateAutomationRules(state, { trigger: 'manual' });
  state = evalRejected.state;
  assert.equal(evalRejected.executions.length, 1);
  assert.equal(evalRejected.executions[0].status, 'rejected_cash');
  assert.equal(state.businessCash, 12000);
  assert.equal(state.stores[0].inventory.water, 25);

  // Включаем частичную закупку при нехватке денег — должно купиться 5 шт. на 100 ₽
  const ruleId = state.automationRules[0].id;
  state = upsertAutomationRule(state, {
    id: ruleId,
    name: 'Частичный автозаказ воды',
    storeId: 'store-kiosk',
    productId: 'water',
    threshold: 30,
    orderQty: 10,
    minCashReserve: 11900,
    allowPartialOnLowCash: true,
  }).state;

  const evalPartial = evaluateAutomationRules(state, { trigger: 'manual' });
  state = evalPartial.state;
  assert.equal(evalPartial.executions[0].status, 'partial_cash');
  assert.equal(evalPartial.executions[0].orderedQty, 5);
  assert.equal(state.stores[0].inventory.water, 30);
  assert.equal(state.businessCash, 11900);
  assert.equal(reconcileLedger(state).isBalanced, true);
});

test('5. Деньги, забранные игроком себе, учитываются отдельно и не искажают операционный результат', () => {
  let state = createInitialGameState();
  state = sellProduct(state, { storeId: 'store-kiosk', productId: 'coffee', qty: 10 }).state; // +1050 ₽
  const beforeWithdraw = reconcileLedger(state);

  const overWithdraw = withdrawOwnerCash(state, { amount: 999999 });
  assert.equal(overWithdraw.ok, false);
  assert.equal(overWithdraw.code, 'INSUFFICIENT_CASH');

  const okWithdraw = withdrawOwnerCash(state, { amount: 1500 });
  assert.equal(okWithdraw.ok, true);
  state = okWithdraw.state;

  const afterWithdraw = reconcileLedger(state);
  assert.equal(afterWithdraw.isBalanced, true);
  assert.equal(state.ownerCash, 1500);
  assert.equal(afterWithdraw.ownerWithdrawn, 1500);
  assert.equal(afterWithdraw.businessExpenses, beforeWithdraw.businessExpenses);
  assert.equal(afterWithdraw.netOperatingResult, beforeWithdraw.netOperatingResult);
  assert.equal(state.businessCash, beforeWithdraw.actualBusinessCash - 1500);
});

test('6. Развитие бизнеса: Ларёк → Магазин → Торговая сеть, скидка −10% и переброска остатков', () => {
  let state = createInitialGameState({ seed: 4242 });

  // В ларьке управление ценой ещё закрыто
  const lockedPrice = setRetailPrice(state, {
    storeId: 'store-kiosk',
    productId: 'coffee',
    retailPrice: 115,
  });
  assert.equal(lockedPrice.ok, false);
  assert.equal(lockedPrice.code, 'STAGE_LOCKED');

  // Настраиваем автозаказ, чтобы ларёк не пустел при многодневном потоке
  state = upsertAutomationRule(state, {
    name: 'Пополнение кофе',
    storeId: 'store-kiosk',
    productId: 'coffee',
    threshold: 10,
    orderQty: 20,
  }).state;
  state = upsertAutomationRule(state, {
    name: 'Пополнение слоек',
    storeId: 'store-kiosk',
    productId: 'pastry',
    threshold: 10,
    orderQty: 20,
  }).state;

  // Симулируем 6 дней (должны накопиться выручка >= 5500, продажи >= 10, касса >= 5500)
  const sim1 = simulateDays(state, { days: 6, seed: 1000 });
  assert.equal(sim1.ok, true);
  state = sim1.state;
  assert.equal(reconcileLedger(state).isBalanced, true);

  const progToShop = getProgressionStatus(state);
  assert.equal(progToShop.canUpgrade, true);

  const upShop = upgradeBusinessStage(state);
  assert.equal(upShop.ok, true);
  state = upShop.state;
  assert.equal(state.stage, 'shop');
  assert.equal(state.stores.length, 2);
  assert.equal(state.stores[1].id, 'store-shop');
  assert.equal(reconcileLedger(state).isBalanced, true);

  // На этапе «Магазин» открывается изменение цены
  const priceRes = setRetailPrice(state, {
    storeId: 'store-shop',
    productId: 'milk',
    retailPrice: 120,
  });
  assert.equal(priceRes.ok, true);
  state = priceRes.state;
  assert.equal(state.stores[1].prices.milk, 120);

  // Добавляем автозаказы для магазина и прогоняем ещё 6 дней для выхода на Торговую сеть
  state = upsertAutomationRule(state, {
    name: 'Магазин: молоко',
    storeId: 'store-shop',
    productId: 'milk',
    threshold: 8,
    orderQty: 15,
  }).state;
  state = upsertAutomationRule(state, {
    name: 'Магазин: сэндвич',
    storeId: 'store-shop',
    productId: 'sandwich',
    threshold: 6,
    orderQty: 12,
  }).state;

  const sim2 = simulateDays(state, { days: 6, seed: 2000 });
  state = sim2.state;
  assert.equal(reconcileLedger(state).isBalanced, true);

  const progToChain = getProgressionStatus(state);
  assert.equal(progToChain.canUpgrade, true, JSON.stringify(progToChain.checks));

  const upChain = upgradeBusinessStage(state);
  assert.equal(upChain.ok, true);
  state = upChain.state;
  assert.equal(state.stage, 'chain');
  assert.equal(state.stores.length, 3);
  assert.equal(state.stores[2].id, 'store-supermarket');

  // Проверка оптовой скидки −10% (кофе 40 -> 36 ₽)
  const cashBeforeDiscountSupply = state.businessCash;
  const discSupply = supplyProduct(state, {
    storeId: 'store-supermarket',
    productId: 'coffee',
    qty: 10,
  });
  assert.equal(discSupply.ok, true);
  state = discSupply.state;
  assert.equal(cashBeforeDiscountSupply - state.businessCash, 360); // 10 * 36 ₽ вместо 400 ₽

  // Проверка межмагазинной переброски остатков (без изменения кассы)
  const cashBeforeTransfer = state.businessCash;
  const fromBefore = state.stores[2].inventory.coffee;
  const toBefore = state.stores[0].inventory.coffee;
  const tr = transferStock(state, {
    fromStoreId: 'store-supermarket',
    toStoreId: 'store-kiosk',
    productId: 'coffee',
    qty: 5,
  });
  assert.equal(tr.ok, true);
  state = tr.state;
  assert.equal(state.businessCash, cashBeforeTransfer);
  assert.equal(state.stores[2].inventory.coffee, fromBefore - 5);
  assert.equal(state.stores[0].inventory.coffee, toBefore + 5);
  assert.equal(reconcileLedger(state).isBalanced, true);
});

test('7. Пакетная генерация большого потока операций и фильтрация журнала', () => {
  let state = createInitialGameState({ seed: 777 });
  state = upsertAutomationRule(state, {
    name: 'Автозаказ кофе',
    storeId: 'store-kiosk',
    productId: 'coffee',
    threshold: 10,
    orderQty: 25,
  }).state;
  state = upsertAutomationRule(state, {
    name: 'Автозаказ воды',
    storeId: 'store-kiosk',
    productId: 'water',
    threshold: 10,
    orderQty: 25,
  }).state;

  const sim = simulateDays(state, { days: 12, trafficMode: 'rush', seed: 900 });
  assert.equal(sim.ok, true);
  state = sim.state;

  assert.ok(state.ledger.length >= 120, `Ожидалось >=120 операций, получено ${state.ledger.length}`);
  const check = reconcileLedger(state);
  assert.equal(check.isBalanced, true);

  const autoSupplies = filterOperations(state.ledger, { source: 'automation', type: 'supply' });
  assert.ok(autoSupplies.length > 0);
  const autoSum = summarizeOperations(autoSupplies);
  assert.equal(autoSum.operationCount, autoSupplies.length);

  const coffeeOps = filterOperations(state.ledger, { productId: 'coffee', dayFrom: 2, dayTo: 6 });
  assert.ok(coffeeOps.every((op) => op.day >= 2 && op.day <= 6));
});

test('8. Причинность адаптации: влияет на будущий спрос, не трогает прошлые операции, сбрасывается к 1.00×', () => {
  let state = createInitialGameState({ seed: 3030 });
  // Запасаем все 4 товара по +45 шт. (итого 5 400 ₽, хватает кассы 12 000 ₽)
  for (const pid of ['coffee', 'water', 'pastry', 'snack']) {
    const supRes = supplyProduct(state, { storeId: 'store-kiosk', productId: pid, qty: 45 });
    assert.equal(supRes.ok, true, supRes.message);
    state = supRes.state;
  }

  // Насыщаем сигналы продаж для snack (батончики), чтобы его множитель заметно вырос
  const sellRes = sellProduct(state, { storeId: 'store-kiosk', productId: 'snack', qty: 50 });
  assert.equal(sellRes.ok, true, sellRes.message);
  state = sellRes.state;

  const snackMult = state.adaptation.byStoreProduct['store-kiosk'].snack.demandMultiplier;
  const waterMult = state.adaptation.byStoreProduct['store-kiosk'].water.demandMultiplier;
  assert.ok(snackMult > 1.25, `Множитель snack должен вырасти (>1.25), сейчас ${snackMult}`);
  assert.equal(waterMult, 1.0);

  // Дополняем запас snack обратно до ровного уровня перед честным A/B сравнением будущего потока
  const missingSnack = 70 - state.stores[0].inventory.snack;
  const restockRes = supplyProduct(state, { storeId: 'store-kiosk', productId: 'snack', qty: missingSnack });
  assert.equal(restockRes.ok, true, restockRes.message);
  state = restockRes.state;

  // Фиксируем снимок журнала, кассы и остатков ДО сброса адаптации
  const ledgerSnapshotBeforeReset = JSON.stringify(state.ledger);
  const cashBeforeReset = state.businessCash;
  const ownerBeforeReset = state.ownerCash;
  const inventoryBeforeReset = JSON.stringify(state.stores[0].inventory);

  // Прогноз показывает более высокую долю батончиков с адаптацией, чем в базе
  const forecastBefore = getDemandForecast(state, 'store-kiosk');
  const snackForecastBefore = forecastBefore.find((r) => r.productId === 'snack');
  assert.ok(snackForecastBefore.adaptedSharePct > snackForecastBefore.baselineSharePct);

  // Будущий прогон 5 волн ПРИ адаптации (с тем же seed)
  let adaptedRun = state;
  let snackSoldAdapted = 0;
  for (let i = 0; i < 6; i += 1) {
    const res = simulateCustomerWave(adaptedRun, { seed: 55500 + i, skipRent: true });
    adaptedRun = res.state;
  }
  snackSoldAdapted = adaptedRun.ledger
    .slice(state.ledger.length)
    .flatMap((op) => op.items)
    .filter((i) => i.productId === 'snack')
    .reduce((acc, i) => acc + Math.abs(i.qtyDelta), 0);

  // Сбрасываем адаптацию и проверяем, что прошлые операции и балансы вообще не изменились!
  const resetRes = resetAdaptationOnly(state);
  assert.equal(resetRes.ok, true);
  const resetState = resetRes.state;
  assert.equal(JSON.stringify(resetState.ledger), ledgerSnapshotBeforeReset);
  assert.equal(resetState.businessCash, cashBeforeReset);
  assert.equal(resetState.ownerCash, ownerBeforeReset);
  assert.equal(JSON.stringify(resetState.stores[0].inventory), inventoryBeforeReset);
  assert.equal(resetState.adaptation.byStoreProduct['store-kiosk'].snack.demandMultiplier, 1.0);
  assert.equal(resetState.adaptation.resetCount, 1);

  // Будущий прогон тех же 6 волн ПОСЛЕ сброса адаптации (с тем же seed)
  let baselineRun = resetState;
  for (let i = 0; i < 6; i += 1) {
    const res = simulateCustomerWave(baselineRun, { seed: 55500 + i, skipRent: true });
    baselineRun = res.state;
  }
  const snackSoldBaseline = baselineRun.ledger
    .slice(resetState.ledger.length)
    .flatMap((op) => op.items)
    .filter((i) => i.productId === 'snack')
    .reduce((acc, i) => acc + Math.abs(i.qtyDelta), 0);

  assert.ok(
    snackSoldAdapted > snackSoldBaseline,
    `С адаптацией должно продаться больше батончиков (${snackSoldAdapted}) чем после сброса (${snackSoldBaseline})`
  );
});

test('10. Дефицит товара и завышение цены снижают множитель адаптации (< 1.00×)', () => {
  let state = createInitialGameState({ seed: 9191 });
  // Обнуляем запас воды и обнуляем сигналы адаптации, чтобы замерить чистый эффект дефицита
  state = sellProduct(state, { storeId: 'store-kiosk', productId: 'water', qty: 25 }).state;
  state = resetAdaptationOnly(state).state;

  for (let i = 0; i < 6; i += 1) {
    state = simulateCustomerWave(state, { trafficMode: 'rush', seed: 1100 + i, skipRent: true }).state;
  }
  const waterAdp = state.adaptation.byStoreProduct['store-kiosk'].water;
  assert.ok(waterAdp.observedStockoutHits > 0, 'Должны накопиться сигналы дефицита воды');
  assert.ok(
    waterAdp.demandMultiplier < 1.0,
    `Множитель воды при частых дефицитах должен упасть ниже 1.00, сейчас ${waterAdp.demandMultiplier}`
  );
});

test('9. Сохранение и восстановление прогресса после перезапуска', () => {
  const map = new Map();
  const mockStorage = {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => map.set(k, String(v)),
  };

  let state = createInitialGameState();
  state = sellProduct(state, { storeId: 'store-kiosk', productId: 'coffee', qty: 4 }).state;
  state = withdrawOwnerCash(state, { amount: 500 }).state;

  assert.equal(saveGameState(state, mockStorage), true);
  const loaded = loadSavedState(mockStorage);
  assert.equal(loaded.businessCash, state.businessCash);
  assert.equal(loaded.ownerCash, 500);
  assert.equal(loaded.ledger.length, state.ledger.length);
  assert.equal(
    loaded.adaptation.byStoreProduct['store-kiosk'].coffee.demandMultiplier,
    state.adaptation.byStoreProduct['store-kiosk'].coffee.demandMultiplier
  );

  // Повреждённые данные не должны ломать игру
  assert.equal(deserializeState('{bad json'), null);
  const tampered = JSON.parse(serializeState(state));
  tampered.businessCash = 999999; // не сходится с журналом
  assert.equal(deserializeState(JSON.stringify(tampered)), null);

  const reset = resetSavedProgress(mockStorage);
  assert.equal(reset.businessCash, 12000);
  assert.equal(reset.ownerCash, 0);
});
