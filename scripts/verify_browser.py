#!/usr/bin/env python3
"""
Сквозная браузерная проверка (E2E) игры «От ларька до торговой сети» в реальном Firefox (Marionette).
Проверяет:
1. Основной сценарий на широком (1440x900) и узком (390x844) экранах.
2. Поставки, продажи, запрет продажи отсутствующего товара и отказ закупки при нехватке денег.
3. Правила автоматизации, реакцию на нехватку денег и автопополнение.
4. Разделение кассы бизнеса и личных денег игрока, развитие Ларёк -> Магазин -> Торговая сеть.
5. Генерацию большого потока операций, поиск/фильтрацию и полную сверку журнала (0 ₽ / 0 шт.).
6. Сохранение в localStorage после перезагрузки страницы, причинность адаптации и её сброс, а также полный сброс игры.
Сохраняет реальные скриншоты в папку screenshots/.
"""

import base64
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
SCREENSHOTS_DIR = ROOT_DIR / 'screenshots'


def find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(('127.0.0.1', 0))
        return int(s.getsockname()[1])


class MarionetteClient:
    def __init__(self, port: int):
        self.port = port
        self.sock = None
        self.msg_id = 0

    def connect(self, timeout_sec: float = 20.0):
        deadline = time.time() + timeout_sec
        last_err = None
        while time.time() < deadline:
            try:
                self.sock = socket.create_connection(('127.0.0.1', self.port), timeout=1.0)
                break
            except OSError as err:
                last_err = err
                time.sleep(0.2)
        if not self.sock:
            raise RuntimeError(f'Не удалось подключиться к Marionette на порту {self.port}: {last_err}')
        self.sock.settimeout(25.0)
        hello = self._recv_packet()
        assert hello.get('marionetteProtocol') == 3, f'Неожиданный протокол Marionette: {hello}'
        self.call('WebDriver:NewSession', {})

    def _recv_packet(self):
        buf = b''
        while b':' not in buf:
            chunk = self.sock.recv(64)
            if not chunk:
                raise RuntimeError('Соединение Marionette закрыто')
            buf += chunk
        length_bytes, rest = buf.split(b':', 1)
        total_len = int(length_bytes)
        while len(rest) < total_len:
            chunk = self.sock.recv(min(65536, total_len - len(rest)))
            if not chunk:
                raise RuntimeError('Обрыв чтения пакета Marionette')
            rest += chunk
        return json.loads(rest[:total_len].decode('utf-8'))

    def call(self, command: str, params: dict | None = None):
        self.msg_id += 1
        payload = json.dumps([0, self.msg_id, command, params or {}]).encode('utf-8')
        packet = f'{len(payload)}:'.encode('ascii') + payload
        self.sock.sendall(packet)
        while True:
            msg = self._recv_packet()
            if isinstance(msg, list) and len(msg) == 4 and msg[0] == 1 and msg[1] == self.msg_id:
                err = msg[2]
                if err is not None:
                    raise RuntimeError(f'Marionette error in {command}: {err}')
                return msg[3]

    def execute_js(self, script: str, args: list | None = None):
        res = self.call(
            'WebDriver:ExecuteScript',
            {'script': script, 'args': args or []},
        )
        return res.get('value')

    def wait_ready(self, timeout_sec: float = 10.0):
        deadline = time.time() + timeout_sec
        while time.time() < deadline:
            ready = self.execute_js('return Boolean(window.__RETAIL_SIM__ && document.querySelector("[data-testid=stage-badge]"));')
            if ready:
                return
            time.sleep(0.08)
        raise RuntimeError('Приложение не инициализировалось вовремя')

    def navigate(self, url: str):
        self.call('WebDriver:Navigate', {'url': url})

    def refresh(self):
        self.call('WebDriver:Refresh', {})

    def set_viewport(self, width: int, height: int):
        # Выставляем размер окна так, чтобы внутренний viewport был близким к целевому
        self.call('WebDriver:SetWindowRect', {'width': width, 'height': height})
        time.sleep(0.2)
        actual = self.execute_js('return {w: window.innerWidth, h: window.innerHeight};')
        dw = width - actual['w']
        dh = height - actual['h']
        if dw != 0 or dh != 0:
            self.call('WebDriver:SetWindowRect', {'width': width + dw, 'height': height + dh})
            time.sleep(0.2)

    def screenshot(self, filename: str, full: bool = True):
        SCREENSHOTS_DIR.mkdir(parents=True, exist_ok=True)
        res = self.call('WebDriver:TakeScreenshot', {'full': full})
        raw = base64.b64decode(res['value'])
        out_path = SCREENSHOTS_DIR / filename
        out_path.write_bytes(raw)
        assert raw[:8] == b'\x89PNG\r\n\x1a\n', f'Файл {out_path} не является корректным PNG'
        return out_path

    def close(self):
        if self.sock:
            try:
                self.call('WebDriver:DeleteSession', {})
            except Exception:
                pass
            try:
                self.sock.close()
            except Exception:
                pass


def click_testid(client: MarionetteClient, testid: str):
    ok = client.execute_js(
        """
        const el = document.querySelector(`[data-testid="${arguments[0]}"]`);
        if (!el) return false;
        el.scrollIntoView({ block: 'center' });
        el.click();
        return true;
        """,
        [testid],
    )
    assert ok, f'Элемент с data-testid="{testid}" не найден для клика'


def set_value_testid(client: MarionetteClient, testid: str, value):
    ok = client.execute_js(
        """
        const el = document.querySelector(`[data-testid="${arguments[0]}"]`);
        if (!el) return false;
        el.value = String(arguments[1]);
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
        """,
        [testid, value],
    )
    assert ok, f'Поле ввода с data-testid="{testid}" не найдено'


def set_checked_testid(client: MarionetteClient, testid: str, checked: bool):
    ok = client.execute_js(
        """
        const el = document.querySelector(`[data-testid="${arguments[0]}"]`);
        if (!el) return false;
        el.checked = Boolean(arguments[1]);
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
        """,
        [testid, checked],
    )
    assert ok, f'Чекбокс с data-testid="{testid}" не найден'


def text_testid(client: MarionetteClient, testid: str) -> str:
    txt = client.execute_js(
        """
        const el = document.querySelector(`[data-testid="${arguments[0]}"]`);
        return el ? el.innerText.trim() : null;
        """,
        [testid],
    )
    assert txt is not None, f'Элемент с data-testid="{testid}" не найден для чтения текста'
    return txt


def get_app_state(client: MarionetteClient):
    return client.execute_js('return window.__RETAIL_SIM__.getState();')


def get_reconcile(client: MarionetteClient):
    return client.execute_js('return window.__RETAIL_SIM__.reconcile();')


def install_error_hooks(client: MarionetteClient):
    client.execute_js(
        """
        window.__E2E_ERRORS__ = [];
        window.addEventListener('error', (e) => window.__E2E_ERRORS__.push(e.message || String(e)));
        window.addEventListener('unhandledrejection', (e) => window.__E2E_ERRORS__.push(String(e.reason)));
        """
    )


def assert_no_js_errors(client: MarionetteClient):
    errs = client.execute_js('return window.__E2E_ERRORS__ || [];')
    assert not errs, f'Обнаружены JS-ошибки в браузере: {errs}'


def main():
    http_port = find_free_port()
    marionette_port = find_free_port()

    tmp_home = tempfile.mkdtemp(prefix='retail-ff-home-', dir='/tmp')
    profile_dir = tempfile.mkdtemp(prefix='retail-ff-prof-', dir=tmp_home)
    (Path(profile_dir) / 'user.js').write_text(
        f'user_pref("marionette.port", {marionette_port});\n',
        encoding='utf-8',
    )

    server_proc = subprocess.Popen(
        ['node', str(ROOT_DIR / 'scripts' / 'serve.mjs')],
        cwd=str(ROOT_DIR),
        env={**os.environ, 'PORT': str(http_port), 'HOST': '127.0.0.1'},
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )

    ff_env = {
        **os.environ,
        'HOME': tmp_home,
        'XDG_CACHE_HOME': str(Path(tmp_home) / 'cache'),
        'XDG_CONFIG_HOME': str(Path(tmp_home) / 'config'),
        'MOZ_HEADLESS': '1',
        'MOZ_DISABLE_CONTENT_SANDBOX': '1',
    }
    ff_proc = subprocess.Popen(
        [
            'firefox',
            '--headless',
            '--no-remote',
            '--profile',
            profile_dir,
            '--marionette',
            'about:blank',
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env=ff_env,
    )

    client = MarionetteClient(marionette_port)
    try:
        # Ждём сервер
        url = f'http://127.0.0.1:{http_port}/'
        for _ in range(30):
            try:
                with socket.create_connection(('127.0.0.1', http_port), timeout=0.5):
                    break
            except OSError:
                time.sleep(0.15)

        client.connect(timeout_sec=20.0)
        client.set_viewport(1440, 900)
        client.navigate(url)
        client.wait_ready()
        client.execute_js('localStorage.clear();')
        client.refresh()
        client.wait_ready()
        install_error_hooks(client)

        # 1. Стартовое состояние на широком экране
        assert 'Ларёк' in text_testid(client, 'stage-badge')
        assert get_app_state(client)['businessCash'] == 12000
        assert get_reconcile(client)['isBalanced'] is True
        client.execute_js('window.scrollTo(0, 0);')
        client.screenshot('01-kiosk-wide.png', full=True)

        # 2. Ручная поставка, ручная продажа, нехватка товара, нехватка денег и автоматизация
        set_value_testid(client, 'qty-store-kiosk-coffee', 5)
        click_testid(client, 'supply-btn-store-kiosk-coffee')
        assert get_app_state(client)['businessCash'] == 11800
        assert get_app_state(client)['stores'][0]['inventory']['coffee'] == 30

        set_value_testid(client, 'qty-store-kiosk-coffee', 10)
        click_testid(client, 'sell-btn-store-kiosk-coffee')
        assert get_app_state(client)['businessCash'] == 12850
        assert get_app_state(client)['stores'][0]['inventory']['coffee'] == 20

        # Запрет продажи товара, которого нет (сначала обнуляем батончик)
        set_value_testid(client, 'qty-store-kiosk-snack', 20)
        click_testid(client, 'sell-btn-store-kiosk-snack')
        assert get_app_state(client)['stores'][0]['inventory']['snack'] == 0
        set_value_testid(client, 'qty-store-kiosk-snack', 1)
        click_testid(client, 'sell-btn-store-kiosk-snack')
        banner = text_testid(client, 'feedback-banner')
        assert 'остаток на полке 0 шт.' in banner, f'Ожидался отказ продажи при 0 шт., получено: {banner}'

        # Отказ ручной закупки при нехватке денег
        set_value_testid(client, 'qty-store-kiosk-coffee', 500)
        click_testid(client, 'supply-btn-store-kiosk-coffee')
        banner_cash = text_testid(client, 'feedback-banner')
        assert 'Не хватает денег на заказ' in banner_cash, f'Ожидался отказ закупки: {banner_cash}'

        # Настройка автоматизации: проверка отказа из-за нехватки денег и успешного автозаказа
        click_testid(client, 'tab-automation')
        set_value_testid(client, 'rule-name', 'Строгий резерв воды')
        set_value_testid(client, 'rule-product', 'water')
        set_value_testid(client, 'rule-threshold', 30)
        set_value_testid(client, 'rule-qty', 10)
        set_value_testid(client, 'rule-reserve', 14300)  # больше свободной кассы
        set_checked_testid(client, 'rule-partial', False)
        click_testid(client, 'create-rule-btn')
        click_testid(client, 'run-automation-btn')
        auto_log_text = text_testid(client, 'automation-log')
        assert 'Отменено (нехватка денег)' in auto_log_text

        # Удаляем тестовое правило с завышенным резервом и ставим боевые правила для ларька
        client.execute_js("document.querySelector('[data-action=\"delete-rule\"]').click();")
        for prod, thr, qty in [('coffee', 12, 20), ('snack', 8, 20)]:
            set_value_testid(client, 'rule-name', f'Автозаказ: {prod}')
            set_value_testid(client, 'rule-product', prod)
            set_value_testid(client, 'rule-threshold', thr)
            set_value_testid(client, 'rule-qty', qty)
            set_value_testid(client, 'rule-reserve', 500)
            click_testid(client, 'create-rule-btn')

        click_testid(client, 'run-automation-btn')
        auto_log_text2 = text_testid(client, 'automation-log')
        assert 'Выполнено' in auto_log_text2
        assert get_app_state(client)['stores'][0]['inventory']['snack'] == 20
        client.screenshot('02-shortages-and-automation-wide.png', full=True)

        # 3. Личный вывод денег игроком + развитие Ларёк -> Магазин -> Торговая сеть
        set_value_testid(client, 'withdraw-amount-input', 1000)
        click_testid(client, 'withdraw-owner-btn')
        assert get_app_state(client)['ownerCash'] == 1000

        # Копим выручку до «Магазина»
        click_testid(client, 'sim-7days-btn')
        click_testid(client, 'tab-progression')
        click_testid(client, 'upgrade-stage-btn')
        assert get_app_state(client)['stage'] == 'shop'
        assert len(get_app_state(client)['stores']) == 2

        # Добавляем автозаказы для Магазина и развиваемся до Торговой сети
        click_testid(client, 'tab-automation')
        for prod, thr, qty in [('milk', 8, 15), ('sandwich', 6, 12), ('pastry', 10, 20)]:
            set_value_testid(client, 'rule-name', f'Магазин: {prod}')
            set_value_testid(client, 'rule-store', 'store-shop')
            set_value_testid(client, 'rule-product', prod)
            set_value_testid(client, 'rule-threshold', thr)
            set_value_testid(client, 'rule-qty', qty)
            set_value_testid(client, 'rule-reserve', 500)
            click_testid(client, 'create-rule-btn')

        click_testid(client, 'sim-7days-btn')
        click_testid(client, 'tab-progression')
        click_testid(client, 'upgrade-stage-btn')
        chain_state = get_app_state(client)
        assert chain_state['stage'] == 'chain'
        assert len(chain_state['stores']) == 3

        # Оптовая скидка -10% и межмагазинная переброска в Торговой сети
        click_testid(client, 'tab-inventory')
        cash_before_disc = get_app_state(client)['businessCash']
        set_value_testid(client, 'qty-store-supermarket-coffee', 10)
        click_testid(client, 'supply-btn-store-supermarket-coffee')
        assert cash_before_disc - get_app_state(client)['businessCash'] == 360

        super_before = get_app_state(client)['stores'][2]['inventory']['coffee']
        kiosk_before = get_app_state(client)['stores'][0]['inventory']['coffee']
        set_value_testid(client, 'transfer-from', 'store-supermarket')
        set_value_testid(client, 'transfer-to', 'store-kiosk')
        set_value_testid(client, 'transfer-product', 'coffee')
        set_value_testid(client, 'transfer-qty', 5)
        click_testid(client, 'transfer-submit-btn')
        after_tr = get_app_state(client)
        assert after_tr['stores'][2]['inventory']['coffee'] == super_before - 5
        assert after_tr['stores'][0]['inventory']['coffee'] == kiosk_before + 5
        client.screenshot('03-chain-progression-wide.png', full=True)

        # 4. Большой поток операций в сети, фильтрация журнала и сверка (0 ₽ / 0 шт.)
        set_value_testid(client, 'sim-traffic-select', 'rush')
        set_value_testid(client, 'sim-days-input', 4)
        click_testid(client, 'sim-custom-btn')

        big_state = get_app_state(client)
        assert len(big_state['ledger']) >= 150, f'Ожидалось >=150 записей журнала, получено {len(big_state["ledger"])}'

        click_testid(client, 'tab-ledger')
        recon = get_reconcile(client)
        assert recon['isBalanced'] is True
        assert recon['cashDiscrepancy'] == 0
        assert recon['ownerDiscrepancy'] == 0
        assert recon['stockDiscrepancy'] == 0
        assert '0 ₽' in text_testid(client, 'recon-cash-diff')
        assert '0 шт.' in text_testid(client, 'recon-stock-diff')

        set_value_testid(client, 'led-query', 'Кофе')
        filtered_txt = text_testid(client, 'led-filtered-summary')
        assert 'Выборка:' in filtered_txt
        click_testid(client, 'led-reset-filters')
        client.screenshot('04-ledger-reconciliation-wide.png', full=True)

        # 5. Адаптация, сохранение после перезагрузки, причинность и сброс адаптации
        click_testid(client, 'tab-adaptation')
        click_testid(client, 'select-store-store-kiosk')
        state_before_reload = get_app_state(client)
        coffee_adp = state_before_reload['adaptation']['byStoreProduct']['store-kiosk']['coffee']
        assert coffee_adp['demandMultiplier'] != 1.0, 'Множитель кофе должен измениться после продаж'

        # Перезагрузка страницы для проверки сохранения в localStorage
        client.refresh()
        client.wait_ready()
        install_error_hooks(client)
        click_testid(client, 'tab-adaptation')
        click_testid(client, 'select-store-store-kiosk')
        state_after_reload = get_app_state(client)
        assert state_after_reload['stage'] == state_before_reload['stage']
        assert state_after_reload['businessCash'] == state_before_reload['businessCash']
        assert state_after_reload['ownerCash'] == state_before_reload['ownerCash']
        assert len(state_after_reload['ledger']) == len(state_before_reload['ledger'])
        assert (
            state_after_reload['adaptation']['byStoreProduct']['store-kiosk']['coffee']['demandMultiplier']
            == coffee_adp['demandMultiplier']
        )

        # Проверяем причинность: до сброса прогноз/множители сдвинуты, а после сброса прошлые операции не меняются
        ledger_len_before_reset = len(state_after_reload['ledger'])
        cash_before_reset = state_after_reload['businessCash']
        owner_before_reset = state_after_reload['ownerCash']
        inv_before_reset = json.dumps(state_after_reload['stores'], sort_keys=True)

        click_testid(client, 'reset-adaptation-btn')
        state_after_adp_reset = get_app_state(client)
        assert state_after_adp_reset['adaptation']['resetCount'] == 1
        assert state_after_adp_reset['adaptation']['byStoreProduct']['store-kiosk']['coffee']['demandMultiplier'] == 1.0
        assert len(state_after_adp_reset['ledger']) == ledger_len_before_reset
        assert state_after_adp_reset['businessCash'] == cash_before_reset
        assert state_after_adp_reset['ownerCash'] == owner_before_reset
        assert json.dumps(state_after_adp_reset['stores'], sort_keys=True) == inv_before_reset
        assert get_reconcile(client)['isBalanced'] is True
        client.screenshot('05-adaptation-and-reset-wide.png', full=True)

        # 6. Узкий мобильный экран (390x844)
        client.set_viewport(390, 844)
        click_testid(client, 'tab-inventory')
        client.execute_js('window.scrollTo(0, 0);')
        overflow_inv = client.execute_js(
            'return { sw: document.documentElement.scrollWidth, iw: window.innerWidth };'
        )
        assert overflow_inv['sw'] <= overflow_inv['iw'], f'Горизонтальный скролл на мобильном экране (inventory): {overflow_inv}'
        client.screenshot('06-mobile-narrow.png', full=True)

        click_testid(client, 'tab-ledger')
        client.execute_js('window.scrollTo(0, 0);')
        overflow_led = client.execute_js(
            'return { sw: document.documentElement.scrollWidth, iw: window.innerWidth };'
        )
        assert overflow_led['sw'] <= overflow_led['iw'], f'Горизонтальный скролл на мобильном экране (ledger): {overflow_led}'
        client.screenshot('07-mobile-ledger-narrow.png', full=True)

        # 7. Полный сброс игры ("Новая игра")
        client.set_viewport(1440, 900)
        click_testid(client, 'new-game-btn')
        click_testid(client, 'confirm-reset-btn')
        reset_full = get_app_state(client)
        assert reset_full['stage'] == 'kiosk'
        assert reset_full['day'] == 1
        assert reset_full['businessCash'] == 12000
        assert reset_full['ownerCash'] == 0
        assert len(reset_full['ledger']) == 2
        assert_no_js_errors(client)

        print('E2E_OK:', {
            'finalResetBalanced': get_reconcile(client)['isBalanced'],
            'chainOpsTested': len(big_state['ledger']),
            'screenshots': sorted(p.name for p in SCREENSHOTS_DIR.glob('*.png')),
        })
    finally:
        client.close()
        for proc in (ff_proc, server_proc):
            proc.terminate()
            try:
                proc.wait(timeout=3)
            except Exception:
                proc.kill()
        shutil.rmtree(tmp_home, ignore_errors=True)


if __name__ == '__main__':
    main()
