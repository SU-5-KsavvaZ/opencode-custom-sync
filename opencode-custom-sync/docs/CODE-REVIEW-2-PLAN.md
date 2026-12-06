# План исправлений по CODE-REVIEW-2.md

Порядок: каждый шаг = правка + проверка (tsc + тесты). В конце — полный прогон,
пересборка бандла, повторное ревью до полного отсутствия ошибок.

## Этап 1. Критические (🔴)

### 1.1 CR-1 — фальшивый `.git` блокирует `git init`
- `src/sync-engine.ts` `ensureRepo`: `needsInit` вычислять по отсутствию `.git/HEAD`
  (а не по существованию каталога `.git`).
- Проверка: новый тест — `ensureStateDir` (создаёт `.git/opencode-sync`) → `ensureRepo`
  (экспортировать) → `git rev-parse --git-dir` exit 0, `git config user.name` применён.

### 1.2 CR-2 — `git config user.*` до `git init`
- `src/sync-engine.ts` `ensureRepo`: перенести оба `git config` после блока `git init`.
- Проверка: тот же тест (config применяется на свежем репозитории).

### 1.3 CR-3 — `sync_restore` возвращает коммит удаления
- `src/deletions.ts` `findLastCommitWithFile`: итерировать `git log --all -30 --format=%H -- <path>`,
  вернуть первый коммит с `git cat-file -e <commit>:<path>` exit 0.
- Проверка: новый тест с реальным git (temp-dir, без сети): add → modify → delete →
  `findLastCommitWithFile` возвращает коммит с последней версией; `restoreFile`
  восстанавливает файл в repo и локально; tombstone удаляется из журнала.

### 1.4 CR-4 — `hasUnpushed` всегда true
- `src/state.ts` `getSyncStatus`: `rev-list --count @{upstream}..HEAD`.
- `src/index.ts` `sync_push`: в ранний выход «Nothing to push» добавить
  `ps.pendingDeletions.length === 0`.
- Проверка: новый тест с реальным git (bare remote + clone): после push — false,
  новый коммит — true.

## Этап 2. Высокий (🟠)

### 2.1 CR-5 — время события удаления вместо времени синка
- `src/index.ts`: `ProjectState.pendingDeletions` → `PendingDeletion[] = { path, at }`;
  watcher кладёт `{ path: c.filePath, at: c.timestamp }`.
- `src/deletions.ts`: `recordDeletion` / `recordDeletionByArea` — необязательный параметр
  `deletedAt`; при дубле (тот же area+rel) обновлять `deletedAt`/`machineId` записи.
- `src/sync-engine.ts`: Source 2 использует `at`.
- Проверка: юнит-тест — deletedAt из события; recreate-guard сохраняет файл с
  mtime больше deletedAt.

### 2.2 CR-6 — вложенные исключённые каталоги в манифесте
- `src/deletions.ts` `scanAreaFiles`: проверка каталога по `entry.name + '/'`
  (basename, как в workspace-sync) в дополнение к `rel + '/'`.
- Проверка: юнит-тест — `src/node_modules/` не попадает в манифест.

### 2.3 CR-7 — дедлок rebase `tombstones.json`
- `src/deletions.ts`: новая функция `resolveTombstoneConflict(repoDir)`:
  если ВСЕ конфликтные файлы (`git diff --name-only --diff-filter=U`) —
  `tombstones.json`,union-мержить stages :2/:3 (дедуп по tombstoneKey, сортировка,
  prune), `git add`, `git -c core.editor=true rebase --continue`; при неудаче —
  `rebase --abort`, return false.
- `src/sync-engine.ts` шаг 1: при конфликте pull сначала пробовать auto-resolve;
  успех → продолжить цикл (обновить remoteCommit); неудача → текущий abort.
- Проверка: тест с реальным git (bare remote + два клона): каждый коммитит свою
  запись в tombstones.json → pull с конфликтом → resolveTombstoneConflict →
  union содержит обе записи, rebase завершён.

## Этап 3. Средний (🟡)

### 3.1 CR-10 — очередь удалений теряется при abort цикла
- `src/index.ts` `safeSync`: НЕ дренировать сплайсом; передавать массив в syncEngine.
- `src/sync-engine.ts`: очищать `pendingDeletions.length = 0` только после успешного
  шага 1.5; при раннем return (шаги 0/1) очередь сохраняется.
- `src/index.ts` watcher: не ставить удаления в очередь при `deletions.enabled === false`.
- Проверка: юнит-тест/эмпирическая проверка + существующие тесты не падают.

### 3.2 CR-11 — restore при «файл уже есть локально» оставляет tombstone
- `src/deletions.ts` `restoreFile`: очистка tombstones.json ДО раннего возврата
  «already exists locally».
- Проверка: тест из 1.3 дополнить сценарием.

### 3.3 CR-8 — подсказка при bootstrap чужого `sync.json`
- `src/index.ts` (проверка бага 7): в лог добавить подсказку
  «укажите workspaceRoot для этой машины в sync.json и перезапустите OpenCode».

### 3.4 CR-9 — мелочи
- Комментарии: `src/index.ts:377` и шапка `src/sync-engine.ts` («push: pull + …» →
  «push: upload/delete only, без pull»).
- `src/watcher.ts` IGNORE_PATTERNS: добавить SQLite (`.db`, `-wal`, `-shm`,
  `.sqlite*`) — согласовать с исключениями sync.
- `src/state.ts` `ensureStateDir`: в exclude-блок добавить `manifest.json*`
  (страховка fallback-пути манифеста).
- Документировать в CODE-REVIEW-2.md: tombstone на каталог (дочки придут с
  манифест-диффом на следующем full-цикле); удаления произвольных файлов configDir
  (безвредный no-op на других машинах).

## Этап 4. Верификация

1. `npm test` (юнит + новые тесты) — все зелёные.
2. `npm run test:e2e` — все зелёные.
3. `npm run build` (tsc) — без ошибок типов.
4. `npm run build:bundle` → скопировать `dist-plugin/custom-sync.ts` в
   `~/.config/opencode/plugins/custom-sync.ts`.
5. Повторное ревью изменённого кода (новый проход CODE-REVIEW): искать новые баги.
6. При находках — вернуться к этапу 1 (процесс повторять, пока ошибок нет).
7. Коммит + push в `opencode-custom-sync.git` (по согласованию).

## Критерии завершения

- Все пункты CR-1…CR-11 закрыты (код или документированное решение).
- Тесты покрывают CR-1, CR-3, CR-4, CR-5, CR-6, CR-7.
- `npm test`, `npm run test:e2e`, `npm run build` — exit 0.
- Бандл пересобран и развёрнут.
- Финальное ревью: новых багов нет.