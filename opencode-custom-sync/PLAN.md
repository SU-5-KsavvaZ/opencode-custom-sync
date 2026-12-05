# PLAN.md — план исправлений по REWIEW.md

Порядок: сначала код (C→M→L), затем тесты, затем сборка, затем ручной e2e,
затем очистка sync-репозитория, затем пуш в репозиторий плагина.

Принцип безопасности: **ни один сценарий не должен приводить к потере данных**.
Все repo→local копирования становятся conflict-safe (сравнение содержимого).

---

## Этап 1. 🔴 Критичные

### 1.1 (C1+C2) Conflict-safe merge для repo→local
- [x] `src/workspace-sync.ts`: `copyFiles` получает режим сравнения:
  - dst нет → копировать (это «add» из репо);
  - содержимое идентично → пропустить (без записи! не дёргать mtime/watcher);
  - содержимое отличается → применить `conflict.onUnresolvable`:
    - `keep-local` (default): оставить локальный, записать remote-версию как
      `<имя>.sync-conflict-<timestamp>` рядом (только если конфликт-копии ещё нет,
      чтобы не плодить по одной на каждый цикл);
    - `keep-remote`: перезаписать локальный remote-версией;
    - `skip`: оставить локальный, ничего не писать.
  - инкрементировать `filesConflict` при каждом конфликте.
- [x] `ALWAYS_EXCLUDE` += `.sync-conflict-*` (чтобы конфликт-копии не уезжали
      обратно в репо), += `*.db-wal`, `*.db-shm` (это закрывает и L5).
      [N2: итоговый паттерн — `*.sync-conflict-*`, см. ниже]
- [x] `src/session-sync.ts`: та же логика в `copyDirToMaybeExisting` вместо
      фиктивного `updated_at` (удалить JSON-валидацию как замену сравнению).

### 1.2 (C3) Сессии: реальный путь + рекурсивный скан JSON
- [x] `src/session-sync.ts`: убрать хардкод `SESSION_DIRS`; рекурсивно сканировать
      переданный каталог (sessionsDir) на `*.json`, пропуская `*.db*`, `.git/`,
      `node_modules/`, `.sync-conflict-*`;relative-подпути сохранять в
      `repoDir/sessions/<rel>` (например `plugin/dcp/ses_x.json`).
- [x] `src/sync-engine.ts` шаг 2: передавать `config.tracks.sessionsDir ||
      localDataDir` вместо `localDataDir`.
- [x] Проверить: dcp-файлы (storage/plugin/dcp/*.json) попадают в
      repo/sessions/plugin/dcp/ и обратно.

### 1.3 (C4) Secrets: расшифровка repo→local
- [x] `src/sync-engine.ts` после pull: если существует
      `repoDir/secrets/.env.enc` → `decrypt()` → записать в `configDir/.env`,
      только если локального `.env` нет или он идентичен расшифрованному;
      иначе (отличается) — keep-local + ошибка в result (не терять ничего).
      Ошибка дешифровки (не тот ключ) → ошибка в result, локальный .env не трогать.

## Этап 2. 🟠 Средние

- [x] (M1) `src/index.ts`: первичный sync — не.await-ить (fire-and-forget с
      .catch-логированием); watcher уже запущен, события не теряются.
- [x] (M2) `src/index.ts` tool `sync_push`: выходить по «нечего пушить» только
      если `!hasUncommitted && !hasUnpushed`.
- [x] (M3) `src/sync-engine.ts`: один объект state на весь цикл; `remoteCommit`
      ставится после pull и сохраняется на шаге 7.
- [x] (M4) `src/watcher.ts` `collectChanges`: `prevHash === undefined && exists`
      считать событием `add`.
- [x] (M5) `src/sync-engine.ts` шаг 5: хранить sha256 открытого текста .env в
      `state.hashes['secrets/.env']`; если хэш не изменился — не перешифровывать
      и не перезаписывать `.env.enc`.
- [x] (M6) spawnSync/event loop — принято как ограничение, в коде не менять
      (обоснование: REWIEW.md M6; риск async-рефакторинга выше выгоды).
- [x] (M7) удаления — принято как ограничение (REWIEW.md M7); в REWIEW.md
      уже задокументировано, код не трогаем.

## Этап 3. 🟡 Низкие

- [x] (L1) удалить мёртвый код: `isExcluded`/`NEVER_SYNC_PATTERNS`
      (sync-engine.ts), `hasUnpushedCommits` (git.ts).
- [x] (L2) `src/config.ts`: принимать числовой `polling.scanInterval`.
- [x] (L6) `tests/stability.test.ts`: исправить порядок аргументов в тесте
      «no backup created...» на `(localDir, repoDir, ...)` — тест начнёт
      проверять реальное поведение keep-local.

## Этап 4. Проверка

- [x] `npm run build` — exit 0, без ошибок TypeScript.
- [x] `npm test` — все тесты зелёные (53+).
- [x] Ручной e2e (test-sync.mjs против реального custom-sync):
  - [x] дcp-сессии появятся в репо (`sessions/plugin/dcp/*.json`);
  - [x] push успешен, remote содержит новые файлы;
  - [x] повторный прогон: идентичные файлы пропускаются (нет spam-коммитов);
  - [x] конфликт-тест: локально изменить файл workspace, положить отличную
        версию в repoDir/workspace → repo→local сохраняет локальный +
        создаёт .sync-conflict-копию, данные не потеряны.

## Этап 5. Очистка sync-репозитория (L3+L4)

- [x] Удалить из репо: `.tools-registered*` (3 файла), локальный остаток
      `.sync-state.json` в корне репозитория.
- [x] Удалить тестовые артефакты: локально из workspace
      (`pull-test.txt`, `push-test.txt`, `sync-test.txt`, `watcher-test.txt`,
      `sync-test-file.txt`) и из `repoDir/workspace/` (иначе восстанут — M7).
- [x] Коммит + push очистки в custom-sync.

## Этап 6. Пуш в репозиторий плагина

- [x] `git add` изменённых исходников + REWIEW.md + PLAN.md (корень workspace,
      remote opencode-custom-sync.git), коммит, push origin main.
      (выполняется этим же коммитом)
- [x] Проверить: `git status` чист (кроме untracked-артефактов, не входящих
      в проект: localflow/, __pycache__, plugin.zip и т.п. — не коммитить).

## Этап 7. Дополнительные исправления (найдены при верификации)

- [x] (N1) `src/workspace-sync.ts` `updateGitignore`: line-based замена
      managed-блока — идемпотентно (старый index-based код добавлял пустую
      строку каждый цикл → spam-коммиты). Очистка `.gitignore` синк-репо:
      commit d5bd936 (−10 002 строки).
- [x] (N2) паттерн исключений конфликт-копий `*.sync-conflict-*` (вместо
      `.sync-conflict-*`) в `ALWAYS_EXCLUDE`, managed-блоке `.gitignore` и
      `.git/info/exclude` (state.ts) — иначе `<name>.sync-conflict-<ts>`
      утекал в репо при local→repo.

## Финал

- [x] Обновить статусы в REWIEW.md (✅ исправлено / ⚠️ ограничение).
- [x] Сообщить пользователю: для подхвата нового кода нужно вручную
      перезапустить OpenCode (O1) — через shell перезапускать ЗАПРЕЩЕНО.