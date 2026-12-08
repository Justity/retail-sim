/**
 * Сохранение и загрузка прогресса игры в localStorage и JSON-снимок.
 */

import { STATE_VERSION, createInitialGameState } from './simulation.mjs';
import { reconcileLedger } from './ledger.mjs';

export const STORAGE_KEY = 'retail_sim_state_v1';

export function serializeState(state) {
  return JSON.stringify(state);
}

export function deserializeState(rawJson) {
  if (!rawJson || typeof rawJson !== 'string') return null;
  try {
    const parsed = JSON.parse(rawJson);
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.version !== STATE_VERSION) return null;
    if (!Array.isArray(parsed.stores) || !Array.isArray(parsed.ledger)) return null;
    if (typeof parsed.businessCash !== 'number' || typeof parsed.ownerCash !== 'number') {
      return null;
    }
    if (!parsed.adaptation || !parsed.adaptation.byStoreProduct) return null;
    const check = reconcileLedger(parsed);
    if (!check.isBalanced) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function loadSavedState(storage = globalThis.localStorage) {
  if (!storage) return createInitialGameState();
  try {
    const raw = storage.getItem(STORAGE_KEY);
    const restored = deserializeState(raw);
    return restored || createInitialGameState();
  } catch {
    return createInitialGameState();
  }
}

export function saveGameState(state, storage = globalThis.localStorage) {
  if (!storage) return false;
  try {
    storage.setItem(STORAGE_KEY, serializeState(state));
    return true;
  } catch {
    return false;
  }
}

export function resetSavedProgress(storage = globalThis.localStorage) {
  const fresh = createInitialGameState();
  if (storage) {
    try {
      storage.setItem(STORAGE_KEY, serializeState(fresh));
    } catch {
      // игнорируем ошибки хранилища
    }
  }
  return fresh;
}
