# CODE-REVIEW-3 — полный систематический проход по всему плагину

Дата: 2026-12-06. Прочитаны целиком все 12 модулей `src/` (config, crypto,
deletions, file-sync, git, index, session-sync, state, sync-engine, types,
watcher, workspace-sync). Baseline: `npm run build` — ок, 94/94 unit, 3/3 e2e.

Критических багов (данные-лосс без Intervention) не найдено. Найдено:
1 значимый (проверен эмпирически), 2 средне-высоких/средних, 2 низких,
косметика.

---

## CR-14 — ЗНАЧИМЫЙ: рассинхрон веток init vs config.repo.branch (эмпирически подтверждён)

`ensureRepo` (sync-engine.ts:70-114) выполняет голый `git init` — создаётся
ветка из `init.defaultBranch` (на многих машинах по умолчанию `master`).
Pull/push жёстко идут в `config.repo.branch` (default `main`), логики
переключения/переименования ветки ВЕЗДЕ нет (проверено grep: только pull/push).

Симуляция (temp-репо, `git -c init.defaultBranch=master init` + remote с main):
- `git push origin main` → **`error: src refspec main does not match any`**, exit 1;
- `git pull --rebase origin main` → exit 0, но ветка остаётся `master`.

Последствия на такой машине:
1. Первый цикл: коммит в master, push падает (ошибка видна в result).
2. Последующие watcher-циклы: нет uncommitted-изменений → блок commit+push
   пропускается ВООБЩЕ → не запушенные коммиты копятся локально молча.
3. `sync_push`: hasUncommitted=false, hasUnpushed=false (у master нет upstream)
   → врёт «Nothing to push».
4. Другая машина никогда не получает изменения. Тихий deadlock.

На текущей машине не проявляется (init.defaultBranch=main), но на второй машине
с нестроящимся git-конфигом — ломается сразу.

**Фикс:** в `ensureRepo` после fetch сверить текущую ветку с
`config.repo.branch` (нужно передать branch в ensureRepo): если отличается —
`git branch -M <branch>` (переименование сохраняет локальные коммиты;
расхождения разрешит следующий `pull --rebase`). Для unborn-ветки (нет
коммитов) `-M` тоже работает. Опционально: `push -u origin <branch>`, чтобы
`hasUnpushed` в sync_status был точным.

---

## CR-15 — СРЕДНЕ-ВЫСОКИЙ (актуально для OneDrive): manifest-diff фиксирует как удаления файлы, которые не прочитались

`scanAreaFiles` (deletions.ts:470-475): файл, у которого упал `hashFile`
(readFileSync — OneDrive placeholder оффлайн, блокировка антивирусом,
права), пропускается из результата. Manifest-diff (sync-engine.ts:357-358):
ключ из старого manifest отсутствует в `current` → **tombstone записывается,
копия в репо удаляется, удаление уходит на ВСЕ машины**.

Watcher-путь защищён guard'ом `existsSync` (sync-engine.ts:378) — placeholder
существует → удаление отменяется. У manifest-пути такой защиты нет.
Workspace пользователя лежит в OneDrive → путь реалистичный. Контент
восстановим через git history / sync_restore, но автоматическое удаление на
всех машинах — undesired behavior.

**Фикс:** `scanAreaFiles` должен возвращать (files, readErrors). Вызов
manifest-diff: для файлов с ошибкой чтения оставить ПРЕДЫДУЩЮЮ запись manifest
(«неизвестно» ≠ «удалено»); в новый manifest не писать ничего по этим ключам
(или писать старый хэш).

---

## CR-16 — СРЕДНИЙ: throttle тупо роняет propagation удалений (deadlock до 30 дней)

`applyJournal` (deletions.ts:341-344): `pending.length > maxPerCycle` →
ничего не применяется, маркеры не ставятся. Pending не уменьшается никогда
(журнал цела). Сценарий: удаление каталога со >100 файлов (manifest-diff
пишет 100+ tombstone за один цикл — нормальное действие пользователя) →
каждый цикл throttle → **не применяется ни одно удаление вообще** (и мелкие,
включая) до prune журнала через 30 дней или ручной правки конфига.

**Фикс:** вместо полного stop — частичное применение: применять не более
`maxPerCycle` самых старых pending tombstone за цикл, остальное оставить
pending (drain 100/цикл). Защиту от шторма даёт offline-gate (deletedAt >=
PROCESS_START), он уже отсекает «шторм после оффлайна».

---

## CR-17 — НИЗКИЙ: phantom-удаления (создал+удалил в одном debounce-окне)

`collectChanges` (watcher.ts:127-132): `!exists` → 'delete' без проверки
`prevHash !== undefined`. Файл, созданный и удалённый внутри одного debounce
(или удалённый до попадания в hashIndex), даёт delete-событие для файла,
который никогда не был в репо → junk tombstone (коммитится, живёт 30 дней).

В основном безобидно (на других машинах файла нет). Опасно только если на
другой машине независимо есть тот же путь с mtime < deletedAt → удалится там.

**Фикс:** в source 2 (sync-engine.ts:376-381) перед recordDeletion проверять,
что файл был известен: копия в репо существует ИЛИ запись в журнале есть ИЛИ
ключ в manifest есть. Нет ни одного → пропустить (файл никогда не синхронизировался).

---

## CR-18 — НИЗКИЙ: нет восстановления после брошенного rebase (краш посреди цикла)

Если OpenCode убит между `pull --rebase` и завершением (конфликт/ошибка),
`.git/rebase-merge` остаётся. Следующий цикл: pull падает («rebase in
progress») → не CONFLICT, не auth → ветка «Pull note» → цикл ПРОДОЛЖАЕТСЯ на
середине-rebase дерева (копирование + коммит на чужом HEAD).

**Фикс:** в начале full-цикла: если существует `.git/rebase-merge` или
`.git/rebase-apply` → `git rebase --abort` (залогировать), затем продолжить.

---

## CR-19 — КОСМЕТИКА: мёртвый код

- `maybeEncrypt` / `maybeDecrypt` (crypto.ts:167-198) — экспортируются, не используются нигде.
- `maskedToken` (git.ts:146) — вычисляется, не используется (токен и так не попадает в вывод git).
- `SYNC_CONFEXT_FILE` (types.ts:115) — не используется + опечатка в имени (CONFEXT).

## Заметки (не баги)

- `loadJournal` при повреждённом JSON возвращает [] → следующий saveJournal
  перезапишет журнал (страховка — git history).
- `acquireLock` (state.ts): stat→write без O_EXCL — теоретический TOCTOU;
  плагин однопроцессный + syncingRepos guard → риск пренебрежим.
- Pull при untracked-конфликте в repoDir → «Pull note» → цикл продолжается;
  возможно только после краша между копированием и коммитом (редко).
- `getSyncStatus.hasUnpushed=false` без upstream (дизайн bug-6 fix); после
  CR-14 имеет смысл `push -u`.

---

## Статусы

| ID | Серьёзность | Статус |
|----|-------------|--------|
| CR-14 | значимый | ✅ исправлен (ensureRepo + параметр branch, branch -M с fallback checkout -B) |
| CR-15 | средне-высокий | ✅ исправлен (scanAreaFiles readErrors + carry-over старых хэшей) |
| CR-16 | средний | ✅ исправлен (батч maxPerCycle самых старых, остаток pending) |
| CR-17 | низкий | ✅ исправлен (guard «известного» файла в source 2) |
| CR-18 | низкий | ✅ исправлен (rebase --abort в начале full-цикла) |
| CR-19 | косметика | ✅ исправлен (maskedToken, SYNC_CONFEXT_FILE удалены; maybeEncrypt/maybeDecrypt оставлены — покрыты тестами) |

Все прежние находки (CR-1…CR-13) — исправлены и покрыты тестами, повторных
проявлений при этом проходе не обнаружено.

## Исправления (2026-12-06)

- **CR-14**: `ensureRepo(repoDir, url, token, branch?)` — после fetch текущая
  ветка сверяется с `config.repo.branch`; при расхождении `git branch -M`,
  fallback `checkout -B` (unborn-ветка). Вызов в `_syncCycle` обновлён.
  Тесты: `tests/cr3-fixes.test.ts` (переименование с сохранением истории,
  unborn-ветка, совпадение, обратная совместимость без аргумента).
- **CR-15**: `scanAreaFiles(root, hashFile, exclude, readErrors?)` — 4-й
  out-параметр собирает ключи с ошибкой чтения; sync-engine переносит для них
  ПРЕДЫДУЩИЕ хэши в новый manifest → manifest-diff не записывает tombstone.
  Тесты: unit в `tests/deletions.test.ts` (readErrors), e2e-сценарий OneDrive
  placeholder закрыт carry-over'ом.
- **CR-16**: `applyJournal` сортирует по `deletedAt`, берёт батч
  `slice(0, maxPerCycle)`, остаток остаётся pending; `ApplyResult.remaining`.
  Тесты: unit cap в `tests/deletions.test.ts`, engine-level drain трёх циклов
  в `tests/cr3-fixes.test.ts` (push-режим).
- **CR-17**: source 2 перед `recordDeletion` проверяет `known` (запись в
  журнале ИЛИ ключ в manifest ИЛИ копия в репо) — phantom пропускается.
  Тест: `tests/cr3-fixes.test.ts` (known удаляется, phantom — нет).
  Побочный эффект: тест CR-12 в `tests/git-fixes.test.ts` дополнен
  предварительным циклом (файл должен войти в manifest baseline).
- **CR-18**: шаг -0.5 в `_syncCycle` — если есть `.git/rebase-merge` /
  `.git/rebase-apply`, выполняется `git rebase --abort` до начала работы.
  Тест: `tests/cr3-fixes.test.ts` (настоящий abandoned rebase с конфликтом).
- **CR-19**: `maskedToken` (git.ts) и `SYNC_CONFEXT_FILE` (types.ts) удалены.
- Проверка: `npm run build` — ок; `npm test` — 102/102; `npm run test:e2e` — 3/3.

### Заметка по ходу тестирования (вне scope CR-14…CR-19, не исправлялась)

Manifest-diff (source 1) при повторной детекции уже записанного удаления
вызывает `recordDeletionByArea`, который обновляет `deletedAt` (поведение из
CR-5). Так как `tombstoneKey` включает `deletedAt`, ключ меняется →
уже применённый tombstone снова становится pending и применяется повторно
(no-op, файл уже удалён). Возникает ровно один лишний цикл на файл на
машину (baseline manifest хранит ключ до следующего скана), impact ограничен:
лишний refresh журнала + временный рост pending/throttle. Потери данных нет
(recreate-guard: mtime воссозданного файла больше обновлённого deletedAt).
Возможный будущий фикс: source 1 не должен обновлять существующую запись
(force refresh только при явном delete→recreate→delete).