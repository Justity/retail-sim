/**
 * Справочники этапов развития, торговых точек и ассортимента.
 * Все закупочные цены кратны 10 ₽, чтобы оптовая скидка −10% давала точные целые рубли.
 */

export const STAGE_ORDER = ['kiosk', 'shop', 'chain'];

export const STAGES = {
  kiosk: {
    id: 'kiosk',
    order: 1,
    name: 'Ларёк',
    subtitle: 'Уличная точка у остановки',
    description:
      'Стартовый формат: один прилавок, 4 ходовых товара, базовые правила автозаказа и ручной контроль кассы.',
    maxAutomationRules: 2,
    wholesaleDiscountRate: 0,
    allowsPriceEditing: false,
    allowsNetworkTransfer: false,
    allowsNetworkRules: false,
    nextStageId: 'shop',
    unlocksSummary: [
      'Точка «Ларёк „У остановки“»',
      '4 базовых товара быстрого спроса',
      'До 2 правил автоматизации',
    ],
  },
  shop: {
    id: 'shop',
    order: 2,
    name: 'Магазин',
    subtitle: 'Полноценный формат у дома',
    description:
      'Вторая точка в жилом квартале, расширенный ассортимент до 7 позиций, гибкое ценообразование и больше правил автозаказа.',
    maxAutomationRules: 5,
    wholesaleDiscountRate: 0,
    allowsPriceEditing: true,
    allowsNetworkTransfer: false,
    allowsNetworkRules: false,
    nextStageId: 'chain',
    upgradeCost: {
      expansionFee: 3500,
      starterStockCost: 2000,
      total: 5500,
    },
    requirements: {
      minTotalRevenue: 5500,
      minSaleOperations: 10,
      minCash: 5500,
    },
    unlocksSummary: [
      'Открывается вторая точка: Магазин «У дома» (+стартовая выкладка на 2 000 ₽)',
      '+3 товара: молоко, сэндвич с индейкой, апельсиновый фреш',
      'Управление розничными ценами в каждой точке',
      'Лимит правил автоматизации расширен до 5',
    ],
  },
  chain: {
    id: 'chain',
    order: 3,
    name: 'Торговая сеть',
    subtitle: 'Три формата под единым управлением',
    description:
      'Флагманский супермаркет, полный каталог из 10 товаров, оптовая скидка −10%, сетевые автозаказы и переброска остатков между точками.',
    maxAutomationRules: 12,
    wholesaleDiscountRate: 0.1,
    allowsPriceEditing: true,
    allowsNetworkTransfer: true,
    allowsNetworkRules: true,
    nextStageId: null,
    upgradeCost: {
      expansionFee: 9500,
      starterStockCost: 4500,
      total: 14000,
    },
    requirements: {
      minTotalRevenue: 20000,
      minSaleOperations: 30,
      minCash: 14000,
    },
    unlocksSummary: [
      'Открывается третья точка: Супермаркет «Сеть Плюс» (+стартовая выкладка на 4 500 ₽)',
      '+3 премиум-позиции: зерновой кофе, домашний торт, готовый ужин шеф-бокс',
      'Оптовая скидка −10% на все закупки у поставщиков',
      'Бесплатная межмагазинная переброска партий и сетевые правила автозаказа (до 12)',
    ],
  },
};

export const STORES = [
  {
    id: 'store-kiosk',
    name: 'Ларёк «У остановки»',
    shortName: 'Ларёк',
    unlockStage: 'kiosk',
    dailyRent: 250,
    trafficMin: 10,
    trafficMax: 15,
    formatFactor: 1.0,
    baselineUnitsPerDay: 8,
    accent: '#d97706',
    description: 'Бойкое место у остановки транспорта. Быстрые покупки напитков и выпечки.',
  },
  {
    id: 'store-shop',
    name: 'Магазин «У дома»',
    shortName: 'Магазин',
    unlockStage: 'shop',
    dailyRent: 550,
    trafficMin: 16,
    trafficMax: 24,
    formatFactor: 1.25,
    baselineUnitsPerDay: 11,
    accent: '#0f766e',
    description: 'Тёплый квартальный магазин с молочной полкой, кулинарией и постоянными жителями.',
  },
  {
    id: 'store-supermarket',
    name: 'Супермаркет «Сеть Плюс»',
    shortName: 'Супермаркет',
    unlockStage: 'chain',
    dailyRent: 1100,
    trafficMin: 26,
    trafficMax: 38,
    formatFactor: 1.55,
    baselineUnitsPerDay: 15,
    accent: '#2563eb',
    description: 'Флагман торговой сети с большим потоком, кондитерской витриной и готовыми ужинами.',
  },
];

export const PRODUCTS = [
  {
    id: 'coffee',
    name: 'Кофе с собой',
    category: 'Напитки',
    baseCost: 40,
    defaultPrice: 105,
    minPrice: 60,
    maxPrice: 180,
    unlockStage: 'kiosk',
    baseDemand: 1.35,
    shelfCapacity: 40,
    icon: '☕',
  },
  {
    id: 'water',
    name: 'Вода 0.5 л',
    category: 'Напитки',
    baseCost: 20,
    defaultPrice: 55,
    minPrice: 30,
    maxPrice: 110,
    unlockStage: 'kiosk',
    baseDemand: 1.2,
    shelfCapacity: 45,
    icon: '💧',
  },
  {
    id: 'pastry',
    name: 'Слойка с сыром',
    category: 'Выпечка',
    baseCost: 30,
    defaultPrice: 85,
    minPrice: 45,
    maxPrice: 150,
    unlockStage: 'kiosk',
    baseDemand: 1.25,
    shelfCapacity: 40,
    icon: '🥐',
  },
  {
    id: 'snack',
    name: 'Ореховый батончик',
    category: 'Снеки',
    baseCost: 30,
    defaultPrice: 75,
    minPrice: 45,
    maxPrice: 140,
    unlockStage: 'kiosk',
    baseDemand: 0.95,
    shelfCapacity: 35,
    icon: '🥜',
  },
  {
    id: 'milk',
    name: 'Фермерское молоко 1 л',
    category: 'Свежее',
    baseCost: 50,
    defaultPrice: 115,
    minPrice: 70,
    maxPrice: 190,
    unlockStage: 'shop',
    baseDemand: 1.1,
    shelfCapacity: 35,
    icon: '🥛',
  },
  {
    id: 'sandwich',
    name: 'Сэндвич с индейкой',
    category: 'Кулинария',
    baseCost: 70,
    defaultPrice: 165,
    minPrice: 100,
    maxPrice: 270,
    unlockStage: 'shop',
    baseDemand: 0.95,
    shelfCapacity: 30,
    icon: '🥪',
  },
  {
    id: 'juice',
    name: 'Апельсиновый фреш',
    category: 'Напитки',
    baseCost: 60,
    defaultPrice: 145,
    minPrice: 85,
    maxPrice: 240,
    unlockStage: 'shop',
    baseDemand: 0.9,
    shelfCapacity: 30,
    icon: '🍊',
  },
  {
    id: 'beans',
    name: 'Зерновой кофе 250 г',
    category: 'Бакалея',
    baseCost: 110,
    defaultPrice: 250,
    minPrice: 150,
    maxPrice: 420,
    unlockStage: 'chain',
    baseDemand: 0.85,
    shelfCapacity: 25,
    icon: '🫘',
  },
  {
    id: 'cake',
    name: 'Домашний торт',
    category: 'Выпечка',
    baseCost: 140,
    defaultPrice: 320,
    minPrice: 190,
    maxPrice: 520,
    unlockStage: 'chain',
    baseDemand: 0.7,
    shelfCapacity: 20,
    icon: '🍰',
  },
  {
    id: 'dinner',
    name: 'Готовый ужин шеф-бокс',
    category: 'Кулинария',
    baseCost: 120,
    defaultPrice: 280,
    minPrice: 160,
    maxPrice: 460,
    unlockStage: 'chain',
    baseDemand: 0.9,
    shelfCapacity: 25,
    icon: '🍱',
  },
];

export const INITIAL_CAPITAL = 15000;

export const INITIAL_KIOSK_STOCK = [
  { productId: 'coffee', qty: 25 },
  { productId: 'water', qty: 25 },
  { productId: 'pastry', qty: 30 },
  { productId: 'snack', qty: 20 },
]; // 25*40 + 25*20 + 30*30 + 20*30 = 3 000 ₽

export const SHOP_STARTER_STOCK = [
  { productId: 'coffee', qty: 10 },
  { productId: 'water', qty: 10 },
  { productId: 'pastry', qty: 10 },
  { productId: 'snack', qty: 5 },
  { productId: 'milk', qty: 6 },
  { productId: 'sandwich', qty: 5 },
  { productId: 'juice', qty: 5 },
]; // 400 + 200 + 300 + 150 + 300 + 350 + 300 = 2 000 ₽

export const SUPERMARKET_STARTER_STOCK = [
  { productId: 'coffee', qty: 15 },
  { productId: 'water', qty: 20 },
  { productId: 'pastry', qty: 15 },
  { productId: 'snack', qty: 15 },
  { productId: 'milk', qty: 12 },
  { productId: 'sandwich', qty: 6 },
  { productId: 'juice', qty: 8 },
  { productId: 'beans', qty: 4 },
  { productId: 'cake', qty: 3 },
  { productId: 'dinner', qty: 2 },
]; // 600+400+450+450+600+420+480+440+420+240 = 4 500 ₽

export const WAVE_SLOTS = ['09:00', '12:30', '16:00', '19:30'];

export function getStageIndex(stageId) {
  return STAGE_ORDER.indexOf(stageId);
}

export function isUnlockedAtStage(itemStageId, currentStageId) {
  return getStageIndex(itemStageId) <= getStageIndex(currentStageId);
}

export function getProductById(productId) {
  return PRODUCTS.find((p) => p.id === productId) || null;
}

export function getStoreMetaById(storeId) {
  return STORES.find((s) => s.id === storeId) || null;
}

export function getUnlockedProducts(stageId) {
  return PRODUCTS.filter((p) => isUnlockedAtStage(p.unlockStage, stageId));
}

export function getUnitSupplyCost(product, stageId) {
  const stage = STAGES[stageId] || STAGES.kiosk;
  const discount = stage.wholesaleDiscountRate || 0;
  return Math.round(product.baseCost * (1 - discount));
}
