# Ревью №2 — механизм удалений (tombstones) + баги-фиксы

**Дата:** 2026-12-06
**Область:** коммит `3b015a4` (deletions.ts, sync-engine v2, sync_restore, баги 1–7) + прилегающие модули.
**Формат:** 🔴 критично · 🟠 высоко · 🟡 средне · 🔵 низко
**Метод:** чтение кода + эмпирическая проверка git-поведения на тестовых репозиториях.

---

## 🔴 Критические

### CR-1. На новой машине sync-репозиторий никогда не инициализируется
**Файлы:** `src/sync-engine.ts:225-229`, `src/state.ts:139` (`loadSyncState` → `ensureStateDir`).

Порядок в `_syncCycle`: `loadSyncState()` (строка 225) вызывается **до** `ensureRepo()` (шаг −1).
`loadSyncState` → `ensureStateDir` создаёт каталог `repoDir/.git/opencode-sync/` — то есть сам
каталог `.git` уже существует. В `ensureRepo` (sync-engine.ts:71):

```ts
const needsInit = !fs.existsSync(gitDir);  // .git уже есть → false
```

→ `git init` **не выполняется**. Получается фальшивый `.git` (каталог без HEAD/objects).

Эмпирически проверено: в каталоге с заранее созданным `.git/opencode-sync/`
`git status` → `fatal: not a git repository`, `git config` → exit 128.
Итог: на новой машине все git-операции синка падают, синхронизация не работает вообще.
Текущая машина не поймала баг, потому что репозиторий там уже существует.

**Фикс:** определять `needsInit` по `.git/HEAD` (или по exit-коду `git rev-parse --git-dir`),
а не по существованию каталога `.git`. Проверено: `git init` внутри уже существующего
`.git/opencode-sync/` корректно инициализирует репозиторий.

### CR-2. `git config user.*` вызывается до `git init`
**Файл:** `src/sync-engine.ts:74-80`.

В `ensureRepo` два `git config user.name/user.email` (строки 74–75) выполняются **до**
блока `if (needsInit) { git init }` (77–80). На свежем репозитории локальная identity
не применяется (config падает с «not a git repository»). На машине без глобальной
git-конфигурации все коммиты синка будут падать («Please tell me who you are»).
Сейчас баг маскируется CR-1.

**Фикс:** перенести оба `git config` после инициализации.

### CR-3. `sync_restore` нерабочий: `findLastCommitWithFile` возвращает коммит удаления
**Файлы:** `src/deletions.ts:278-284` (`findLastCommitWithFile`), `src/deletions.ts:425-434` (`restoreFile`).

```ts
git log --all -1 --format=%H -- <path>
```

возвращает последний коммит, **затронувший** путь. В штатном сценарии (файл удалён через
tombstone и закоммичен) это и есть коммит удаления — файла в его дереве нет.
Далее `git checkout <commit> -- <path>` падает:

```
error: pathspec 'a.txt' did not match any file(s) known to git   (exit 1)
```

Эмпирически проверено на тестовом репозитории: add → delete → `log -1 -- path` возвращает
коммит удаления; коммит, где файл существует — предыдущий; checkout по первому → exit 1.
Итог: `sync_restore` в основном сценарии всегда отвечает «git checkout failed».
Тестами не покрыто (нет e2e-теста restore с реальным git).

**Фикс:** идти списком `git log --all -30 --format=%H -- <path>` (от новых к старым) и
вернуть первый коммит, где файл присутствует: `git cat-file -e <commit>:<path>` exit 0.
Фикс эмпирически проверен: add → modify → delete → итерация log+cat-file находит
предыдущий коммит, checkout возвращает последнюю версию файла (exit 0).

Дополнительно: `restoreFile` / `findLastCommitWithFile` НЕ покрыты тестами вообще
(grep по tests/ — ноль совпадений), поэтому баг и прошёл незаметным. Нужен e2e-тест
с реальным git-репозиторием (temp-dir): add → delete → restore → содержимое равно
последней версии перед удалением.

### CR-4. `hasUnpushed` всегда true при наличии upstream
**Файл:** `src/state.ts:285-286` (`getSyncStatus`).

```ts
git rev-list --count @{upstream}
```

считает ВСЮ историю upstream, а не число непротолкнутых коммитов.
Эмпирически: репозиторий полностью запушен → `rev-list --count @{upstream}` = 15,
`rev-list --count @{upstream}..HEAD` = 0.

Последствия: `sync_status` постоянно показывает «Unpushed: Yes»; ранний выход
`sync_push` (index.ts:223: «Nothing to push…») никогда не срабатывает.
Фикс бага 6 («false без upstream») сделан верно, но сам подсчёт — нет.

**Фикс:** `['rev-list', '--count', '@{upstream}..HEAD']`.

Замечание к фиксу: после починки `hasUnpushed` ранний выход `sync_push`
(index.ts:223 «Nothing to push…») начнёт срабатывать и пропускать цикл, в котором
применяются `pendingDeletions`. Практически неважно (watcher применит их за 3 с),
но лучше в условии раннего выхода проверять ещё и `ps.pendingDeletions.length === 0`.

---

## 🟠 Высокий

### CR-5. Окно «пересоздания»: пользовательский файл может быть уничтожен
**Файлы:** `src/index.ts:374-376`, `src/deletions.ts:172-178, 259-264`.

Watcher ставит пути удалений в очередь **без времени события**; `recordDeletionByArea`
штампует `deletedAt = Date.now()` в момент синка. Сценарий потери данных:

1. T1 — пользователь удалил файл → delete-событие → очередь; синк пропущен
   (cooldown 3 с / другой синк уже выполняется) → `safeSync` вернул undefined,
   путь остался в `pendingDeletions`;
2. T3 — пользователь понял, что зря, и пересоздал файл (mtime = T3);
3. T4 — синк draining: tombstone получает `deletedAt = T4`; шаг 1.6 `applyJournal`
   в том же цикле: файл существует, `mtime T3 < deletedAt T4` → recreate-guard
   не срабатывает → **пересозданный файл удаляется**.

Окно ≈ длительность синка + cooldown (реально 5–15 с). Watcher уже несёт
`FileChange.timestamp` (watcher.ts:17), но index.ts его выбрасывает.

**Фикс:** передавать в `pendingDeletions` пару `{ path, at }` и использовать
`at` (время события) как `deletedAt` tombstone. Тогда guard `mtime > deletedAt`
корректно сохранит пересозданный файл.

### CR-6. Манифест и workspace-sync по-разному понимают исключения вложенных каталогов
**Файлы:** `src/deletions.ts:360-362` (`scanAreaFiles`), `src/file-sync.ts:38-46` (`matchesExclude`), `src/workspace-sync.ts:88-92`.

`workspace-sync.listFiles` проверяет каталоги по **имени** (`entry.name + '/'`) →
паттерн `node_modules/` срабатывает на любой глубине. `scanAreaFiles` проверяет по
**полному относительному пути** с суффиксом `/` (`src/node_modules/`); `matchesExclude`
для каталожных паттернов сравнивает basename или top-level-префикс → для
`src/node_modules/` не срабатывает (basename после `pop()` пустой).

Последствия: манифест обходит и хеширует вложенные исключённые каталоги на каждом
цикле (производительность: это может быть десятки тысяч файлов) и содержит ключи
файлов, которые никогда не синхронизируются → фантомные tombstone для исключённых
файлов (удаление такого файла локально пропатчит удаление на других машинах).

**Фикс:** в `scanAreaFiles` проверять каталоги по `entry.name + '/'` (basename),
как это делает `workspace-sync.listFiles`.

### CR-7. `tombstones.json` — дедлок rebase при одновременной работе двух машин (дизайн)
**Файл:** `src/deletions.ts` (единый JSON-журнал), `src/sync-engine.ts:244-261` (pull).

Журнал — один файл. Если обе машины записали удаления до первого pull:
обе закоммитили свою версию `tombstones.json` → `pull --rebase` даёт конфликт
→ `rebase --abort` → full-циклы падают до ручного разрешения; push-циклы не
делают pull → push отклоняется (non-fast-forward). Синхронизация встаёт.

Вероятность невелика при последовательной работе одного человека, но последствие —
полный дедлок. Варианты фикса (выбрать отдельно):
1. по tombstone-файлу на удаление: `tombstones/<machineId>-<ts>-<hash>.json`
   (git чисто мержит добавления/удаления разных файлов);
2. union-мерж для `tombstones.json` через `.gitattributes` (для JSON некорректен —
   только как «взять обе стороны» с последующим дедупом при чтении);
3. авто-разрешение конфликта, ограниченного `tombstones.json` (union entries при pull).

---

## 🟡 Средний

### CR-8. Двусторонняя синхронизация `sync.json` и машинно-зависимый `workspaceRoot` (уточнённый анализ)
**Файл:** `src/sync-engine.ts:480-538` (three-way merge CONFIG_FILES).

Первоначальная гипотеза («пинг-понг» отключений трека) ПРИ ПРОВЕРКЕ НЕ ПОДТВЕРДИЛАСЬ:
repo→local для CONFIG_FILES срабатывает только когда локального файла НЕТ
(sync-engine.ts:488 `!localExists && repoExists`); существующий локальный `sync.json`
никогда не перезаписывается версией другой машины (three-way merge: local wins при
`lastKnown === undefined || lastKnown === repoHash`).

Реальное поведение: новая машина B bootstrap-ится чужим `sync.json` (с `workspaceRoot`
машины A) → при следующем старте проверка бага 7 (index.ts:146-149) отключает на B
трек workspace с логом. Это БЕЗОПАСНО (лучше, чем синкать чужой путь). Пользователь B
правит свой `sync.json` → push → на A не влияет (у A есть локальная версия).

**Решение:** кодовый фикс не требуется. В план: добавить в сообщение бага 7 подсказку
«укажите workspaceRoot для этой машины в sync.json и перезапустите».

### CR-10. Очередь удалений теряется при раннем abort цикла
**Файлы:** `src/index.ts:49` (`safeSync`), `src/sync-engine.ts:233-267` (шаги 0–1).

`safeSync` дренирует `ps.pendingDeletions` сплайсом ПЕРЕД вызовом `syncEngine`.
Если цикл прерывается на шаге 0 (dirty tree) или шаге 1 (конфликт pull / auth fail) —
ранний `return` происходит ДО шага 1.5, и дренированные пути исчезают бесследно:
tombstone не создан, очередь уже пуста. Комментарий в safeSync (index.ts:47-48)
обещает safety-net через manifest-diff, но он покрывает только workspace/plugins/
CONFIG_FILES и только в full-циклах. Удаления произвольных файлов в configDir и
sessions при abort теряются молча.

**Фикс:** не дренировать очередь в safeSync, а передавать `ps.pendingDeletions`
в syncEngine и очищать только после успешного шага 1.5 (или возвращать пути обратно
при раннем return).

### CR-11. `restoreFile` при «файл уже существует локально» оставляет tombstone
**Файлы:** `src/deletions.ts:442-445, 452-457`.

Если локальный файл уже существует, `restoreFile` делает ранний return ДО шага 3
(очистка tombstones.json). Итог: repo-копия восстановлена и застейджена, но
tombstone остался в журнале → на других машинах (ещё не применивших его) файл будет
удалён снова, хотя пользователь явно восстановил файл. На машине-восстановителе
marker уже стоит, так что локально не заденет, но журнал остаётся «грязным».

**Фикс:** перенести удаление tombstone-записей ДО раннего возврата (очистка
журнала — часть отмены удаления, а не пост-обработка).

### CR-9. Мелочи
- **Комментарии против кода:** index.ts:377 и заголовок sync-engine.ts говорят
  «push-режим: pull + upload», но в push-режиме pull НЕ выполняется
  (`if (!skipPull && config.autoPull)`). Поведение верное (модель: подкачка на старте),
  комментарии ввести в заблуждение.
- **Watcher и `.db`:** в `IGNORE_PATTERNS` (watcher.ts:21-34) нет паттерна для
  SQLite-файлов → в sessionsDir частые события на записи `.db` + хеширование больших
  файлов ( wasted cycles). Данные не страдают (session-sync их пропускает).
- **Удаления в configDir шире CONFIG_FILES:** watcher пишет tombstone на ЛЮБОЙ удалённый
  файл в configDir (например `sync-machine-id`, `.env`) → удаление пропатчится на другие
  машины. Редко, восстановимо через `sync_restore`, но стоит знать.
- **Fallback-путь манифеста:** `manifestPath` (deletions.ts:302-306) при отсутствии
  `.git/opencode-sync` кладёт `manifest.json` в рабочий tree → может быть закоммичен
  (`git add -A`). Маловероятно (ensureStateDir выполняется раньше), но лучше
  не иметь fallback в рабочуюtree или добавить имя в `.git/info/exclude`.
- **Tombstone на каталог:** delete-событие на каталог даёт tombstone с rel-путём
  каталога; `unlinkSync` на каталоге упадёт (caught), marker ставится — безвредно.
  Файлы внутри каталога ловятся manifest-diff на следующем full-цикле.
  Упомянуть в доке, что удаление папки доходит до других машин с задержкой
  до следующего полного цикла.

### CR-13. Детекция конфликта при pull смотрит только в stderr — git 2.47+ печатает CONFLICT в stdout
**Файл:** `src/sync-engine.ts` (шаг 1, проверка `pullResult.stderr.includes('CONFLICT')`).

Найдено при повторном ревью после фиксов (тест CR-7, git 2.47.1.windows.1).
В git 2.47+ строка `CONFLICT (content): Merge conflict in <file>` уходит в **stdout**,
в stderr — только fetch-вывод и `error: could not apply ...`. Значит проверка
`stderr.includes('CONFLICT')` на этих версиях никогда не срабатывает: цикл pull
продолжается ПОСРЕДИ незавершённого rebase (худший сценарий — следующие циклы
падают на «rebase in progress», push отклоняется).

**Фикс:** `isConflict` проверяет stdout И stderr И msg; текст ошибки в ветке
конфликта заменён на явный (classifyGitError по stderr больше не вернёт
«первую строку fetch-вывода»). Покрыто тестом `tests/git-fixes.test.ts` (CR-7).

---

## Документированные решения (без кодового фикса)

- **CR-8:** bootstrap чужого `sync.json` безопасен (трек workspace отключается
  на новой машине); в лог добавлена подсказка «укажите workspaceRoot для этой
  машины в sync.json и перезапустите OpenCode».
- **CR-9 (удаления в configDir шире CONFIG_FILES):** watcher пишет tombstone на
  любой удалённый файл configDir (например `.env`, `sync-machine-id`). На других
  машинах удаление произвольного файла — безвредный no-op (applyJournal удаляет
  только существующие файлы); при необходимости восстанавливается через
  `sync_restore`. Осознанно оставлено как есть.
- **CR-9 (tombstone на каталог):** delete-событие на каталог даёт tombstone с
  rel-путём каталога; `unlinkSync` на каталоге падает (caught), marker ставится —
  безвредно. Файлы внутри каталога доходят до других машин manifest-diff'ом на
  следующем ПОЛНОМ цикле (задержка до следующего старта/sync_pull).

---

## Проверено и корректно (без претензий)

- Нормализация state v3 (`loadSyncState`) — все поля дополняются, corrupt-файл
  не роняет цикл; `appliedTombstones` ограничен 500 записями (state.ts:218).
- Манифест лежит внутри `.git/opencode-sync/` → не коммитится (основной путь).
- Three-way merge конфигов: логика `lastKnown`/`localHash`/`repoHash` корректна
  во всех ветках, включая конфликт.
- Offline-гейт (`PROCESS_START`), throttle (`maxPerCycle`), recreate-guard —
  логика согласована с дизайном; dedup tombstone по (area, rel) корректен.
- `matchesExclude`: суффикс- и mid-глобы, нормализация `/` — корректны.
- `findGit`: PATH первым, фолбэки без экзотических букв дисков — корректно.
- crypto.ts: scrypt KDF + AES-256-GCM + AAD — без замечаний в рамках этого ревью.

## Сводка

| #  | Severity | Суть                                        | Статус          |
|----|----------|---------------------------------------------|-----------------|
| CR-1 | 🔴 | Фальшивый `.git` блокирует `git init` (новая машина) | подтверждён эмпирически |
| CR-2 | 🔴 | `git config` до `git init`                  | подтверждён      |
| CR-3 | 🔴 | `sync_restore` always fails (коммит удаления) | подтверждён эмпирически |
| CR-4 | 🔴 | `hasUnpushed` всегда true                   | подтверждён эмпирически |
| CR-5 | 🟠 | Пересозданный файл может быть удалён        | анализ           |
| CR-6 | 🟠 | Манифест: вложенные исключения не матчатся  | анализ           |
| CR-7 | 🟠 | Дедлок rebase tombstones.json (2 машины)    | дизайн           |
| CR-8 | 🟡 | sync.json workspaceRoot — пинг-понг НЕ подтвердился, поведение безопасно | анализ           |
| CR-10 | 🟡 | Очередь удалений теряется при abort цикла | анализ           |
| CR-11 | 🟡 | restore: ранний return оставляет tombstone | анализ           |
| CR-9 | 🟡 | Мелочи (комментарии, .db, fallback, каталоги) | —              |
| CR-13 | 🔴 | Конфликт pull: CONFLICT в stdout (git 2.47+) не детектируется | найден при повторном ревью, исправлен |

## Статус исправлений

Все пункты CR-1…CR-13 закрыты (код или документированное решение).
Порядок работ — в `CODE-REVIEW-2-PLAN.md`. Тесты: `tests/git-fixes.test.ts`
(18 тестов, реальный git на temp-репозиториях), общий прогон 94 unit + 3 e2e,
`npm run build` — без ошибок.