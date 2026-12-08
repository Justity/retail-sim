#!/usr/bin/env python3
"""
Генератор читаемой истории работы с AI (docs/ai-history.md) из реального транскрипта сессии.
Автоматически санитизирует имя пользователя ОС, домашние пути, идентификаторы сессии и
служебные теги платформы, а также явно отмечает недоступные части истории.
"""

import getpass
import json
import os
import re
import sys
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
OUT_PATH = ROOT_DIR / 'docs' / 'ai-history.md'


def find_transcript_path() -> Path | None:
    env_path = os.environ.get('ANTIGRAVITY_TRANSCRIPT')
    if env_path and Path(env_path).is_file():
        return Path(env_path)

    brain_dir = Path.home() / '.gemini' / 'antigravity-cli' / 'brain'
    if not brain_dir.is_dir():
        return None
    candidates = sorted(
        brain_dir.glob('*/.system_generated/logs/transcript_full.jsonl'),
        key=lambda p: p.stat().st_mtime,
        reverse=True,
    )
    return candidates[0] if candidates else None


def sanitize_text(text: str, conv_id: str | None = None) -> str:
    if not text:
        return ''
    home_dir = str(Path.home())
    user = getpass.getuser()
    result = text
    # Убираем служебные метаданные окружения, добавляемые клиентом CLI
    result = re.sub(r'<ADDITIONAL_METADATA>.*?</ADDITIONAL_METADATA>', '', result, flags=re.DOTALL)
    result = re.sub(r'<USER_SETTINGS_CHANGE>.*?</USER_SETTINGS_CHANGE>', '', result, flags=re.DOTALL)
    result = result.replace('<USER_REQUEST>', '').replace('</USER_REQUEST>', '')

    result = result.replace(str(ROOT_DIR), '<REPO_ROOT>')
    result = result.replace(home_dir, '<HOME_DIR>')
    if conv_id:
        result = result.replace(conv_id, '<SESSION_ID>')
    if user and len(user) >= 3 and user not in {'root', 'node', 'user', 'app'}:
        result = re.sub(rf'\b{re.escape(user)}\b', '<USER>', result, flags=re.IGNORECASE)
    return result.strip()


def summarize_tool_call(tc: dict, conv_id: str | None) -> str:
    name = tc.get('name', 'unknown_tool')
    args = tc.get('args') or {}
    if name in ('read_file', 'write_file', 'edit_file'):
        p = sanitize_text(str(args.get('Path', '')), conv_id)
        return f'`{name}` → `{p}`'
    if name == 'run_command':
        summary = sanitize_text(str(args.get('toolSummary', 'Выполнение команды')), conv_id)
        cmd = sanitize_text(str(args.get('CommandLine', '')), conv_id)
        if len(cmd) > 160:
            cmd = cmd[:157] + '...'
        return f'`run_command` ({summary}): `{cmd}`'
    if name == 'update_steps':
        steps = args.get('steps') or []
        active = [s.get('title', '') for s in steps if s.get('status') == 'in_progress']
        done_cnt = sum(1 for s in steps if s.get('status') == 'done')
        return f'`update_steps`: выполнено {done_cnt}/{len(steps)}' + (
            f', текущий: «{active[0]}»' if active else ''
        )
    if name == 'exit_plan_mode':
        return '`exit_plan_mode` → утверждён полный план реализации и проверки'
    return f'`{name}`'


def extract_tool_result(content: str, conv_id: str | None) -> str:
    cleaned = sanitize_text(content, conv_id)
    lines = [
        ln
        for ln in cleaned.splitlines()
        if not ln.startswith(('Created At:', 'Completed At:'))
        and 'which: no ' not in ln
        and 'There were sandbox errors' not in ln
    ]
    joined = '\n'.join(lines).strip()
    if len(joined) > 520:
        joined = joined[:517] + '\n... (вывод сокращён для читаемости)'
    return joined


def main():
    transcript_path = find_transcript_path()
    if not transcript_path:
        if OUT_PATH.is_file():
            print('Локальный файл транскрипта отсутствует; оставлен существующий docs/ai-history.md.')
            return
        print('Файл транскрипта не найден и docs/ai-history.md отсутствует.', file=sys.stderr)
        sys.exit(1)

    conv_id = transcript_path.parents[2].name if len(transcript_path.parents) >= 3 else None

    with transcript_path.open('r', encoding='utf-8') as f:
        rows = [json.loads(line) for line in f if line.strip()]

    user_requests = []
    approved_plan = None
    action_log = []

    for row in rows:
        rtype = row.get('type')
        src = row.get('source')
        step_idx = row.get('step_index')
        ts = row.get('created_at', '')

        if rtype == 'USER_INPUT' and src == 'USER_EXPLICIT':
            user_requests.append((step_idx, ts, sanitize_text(row.get('content', ''), conv_id)))
            continue

        if rtype == 'PLANNER_RESPONSE':
            tcs = row.get('tool_calls') or []
            if not tcs:
                continue
            summaries = []
            for tc in tcs:
                if tc.get('name') == 'exit_plan_mode':
                    plan_text = tc.get('args', {}).get('plan')
                    if plan_text:
                        approved_plan = sanitize_text(plan_text, conv_id)
                summaries.append(summarize_tool_call(tc, conv_id))
            action_log.append({
                'step': step_idx,
                'ts': ts,
                'kind': 'ai_actions',
                'items': summaries,
            })
            continue

        if rtype == 'GENERIC' and src == 'MODEL':
            content = row.get('content', '')
            if any(
                marker in content
                for marker in (
                    'Command exited with code',
                    'E2E_OK',
                    'tests ',
                    'PRIVACY_OK',
                    'AI_HISTORY_EXPORTED',
                )
            ):
                action_log.append({
                    'step': step_idx,
                    'ts': ts,
                    'kind': 'tool_output',
                    'text': extract_tool_result(content, conv_id),
                })

    lines = [
        '# История работы с AI («От ларька до торговой сети»)',
        '',
        'Документ сформирован из реального журнала сессии с удалением локального имени пользователя ОС, путей файловой системы, идентификаторов сессии и служебных системных инструкций.',
        '',
        '## 1. Реальные запросы пользователя',
        '',
    ]

    for idx, ts, text in user_requests:
        lines.append(f'### Запрос (шаг {idx}, {ts})')
        lines.append('')
        lines.append('> ' + text.replace('\n', '\n> '))
        lines.append('')

    lines.extend([
        '## 2. Ключевой ответ AI на этапе проектирования (утверждённый план)',
        '',
        'В начале сессии AI изучил `brief/game.txt`, `brief/general.md` и локальное окружение (Node.js, Python 3, headless Firefox Marionette) и сформировал архитектурный план:',
        '',
    ])

    if approved_plan:
        lines.append(approved_plan)
    else:
        lines.append('_Текст плана не найден в транскрипте._')
    lines.append('')

    lines.extend([
        '## 3. Хронология реальных шагов AI, доработок и проверок',
        '',
        'Ниже перечислены реальные действия модели (без скрытых служебных инструкций и черновых размышлений) и фактические результаты проверок:',
        '',
    ])

    for entry in action_log:
        if entry['kind'] == 'ai_actions':
            lines.append(f'- **Шаг {entry["step"]}** (`{entry["ts"]}`):')
            for item in entry['items']:
                lines.append(f'  - {item}')
        elif entry['kind'] == 'tool_output':
            lines.append(f'  - **Результат выполнения (шаг {entry["step"]}):**')
            lines.append('    ```text')
            for out_line in entry['text'].splitlines():
                lines.append('    ' + out_line)
            lines.append('    ```')

    lines.extend([
        '',
        '## 4. Недоступные части и ограничения выгрузки',
        '',
        '- **Финальное сообщение AI пользователю** после финальной проверки и коммита отсутствует в данном файле, поскольку `docs/ai-history.md` записывается и фиксируется в git до отправки завершающего ответа.',
        '- **Системные инструкции платформы и внутренние рассуждения модели (`thinking`, `<SYSTEM_MESSAGE>`, `<ADDITIONAL_METADATA>`)** не включены в публичную историю.',
        '- **Локальные пути, идентификаторы сессии и имя системного пользователя** заменены на плейсхолдеры (`<REPO_ROOT>`, `<HOME_DIR>`, `<SESSION_ID>`, `<USER>`) в рамках очистки от персональных данных.',
        '',
    ])

    OUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    OUT_PATH.write_text('\n'.join(lines), encoding='utf-8')
    print(f'AI_HISTORY_EXPORTED: {OUT_PATH.relative_to(ROOT_DIR)} (steps processed: {len(rows)})')


if __name__ == '__main__':
    main()
