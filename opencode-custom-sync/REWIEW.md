# REWIEW.md — аудит проекта opencode-custom-sync

Дата: 2026-12-05. Полный обзор всех модулей (index, config, git, sync-engine,
session-sync, workspace-sync, state, crypto, watcher) + проверка working-состояния
(лог плагина, содержимое sync-репозитория, конфиг OpenCode, данные dcp-сессий).

Сортировка: 🔴 критичные (потеря данных / трек не работает) → 🟠 средние → 🟡 низкие.
Статусы проставляются по ходу выполнения PLAN.md.

**ИТОГ (2026-12-05):** все баги C1–C4, M1–M5, L1–L6 и новые N1–N2 исправлены.
Сборка `npm run build` — exit 0; тесты 53/53; e2e-скрипт (реальный sync-цикл +
синтетические тесты C1/C4/M5/N1/N2) — все проверки PASS. Ограничения M6/M7 и
операционные заметки O1–O3 задокументированы как принятыми.

---

## 🔴 Критичные

### C1. Workspace repo→local безусловно перезаписывает локальные файлы
**Файл:** `src/workspace-sync.ts` (`copyFiles`, direction `repo-to-local`)
**Суть:** Все файлы из `repoDir/workspace` копируются в workspace поверх локальных
без какого-либо сравнения. `config.conflict` (strategy/onUnresolvable) в
workspace-sync **игнорируется полностью**.
**Сценарий потери:** на машине B есть незакоммиченные правки файла X; машина A
запушила свою версию X; B делает pull → в repoDir новая версия X → repo→local
затирает правки B **до того**, как local→repo успевал их закоммитить. Данные
потеряны безвозвратно.
**Примечание:** сравнение по mtime не спасает — после `git pull/checkout` mtime
файлов репозитория = время checkout («сейчас»), т.е. remote всегда «новее».
Единственный надёжный способ — сравнение содержимого.
**Статус:** ✅ исправлено — `src/file-sync.ts` `mergeCopyFile`: сравнение
содержимого; identical → skip (без mtime-churn); конфликт → `<name>.sync-conflict-<ts>`
(дедуплицированная) при keep-local, перезапись при keep-remote. Проверено e2e Test 3.

### C2. Стратегия сессий «updated_at» — фиктивная
**Файл:** `src/session-sync.ts` (`copyDirToMaybeExisting`)
**Суть:** При `strategy === 'updated_at'` (маппинется из `conflict.strategy:
'merge'` — значение по умолчанию!) существующий локальный файл **всегда
перезаписывается** версией из репозитория. Сравнения mtime/хэшей нет вообще;
единственная проверка — валидность локального JSON (чтоbesides не защищает от
перезаписи свежей версии старой). Тот же сценарий потери данных, что и C1.
**Статус:** ✅ исправлено — `syncSessions` использует `mergeCopyFile`
(сравнение содержимого, conflict-safe), фиктивная стратегия «updated_at» удалена.

### C3. Трек сессий — молчаливый no-op (сессии не синхронизируются вовсе)
**Файлы:** `src/sync-engine.ts` (шаг 2), `src/session-sync.ts` (`SESSION_DIRS`)
**Суть:** Две ошибки одновременно:
1. `syncEngine` передаёт в `syncSessions` `localDataDir`
   (`~/.local/share/opencode`), игнорируя `config.tracks.sessionsDir`
   (`~/.local/share/opencode/storage`) — вопреки заявленному P0-5.
2. `session-sync` жёстко ищет только подкаталоги `session/`, `message/`, `part/`
   — их **не существует** в OpenCode v2.3.2 (нативные сессии лежат в SQLite
   `opencode.db`, который исключён из синка by design). Реальные данные сессий
   (плагин `@tarquinen/opencode-dcp`) лежат в `storage/plugin/dcp/*.json`
   (10 файлов, 0.19 MB) — их не синхронизирует никто.
**Итог:** требование «сессии (без SQLite) должны синхронизироваться» не выполнено.
**Статус:** ✅ исправлено — рекурсивный scan `*.json` по `sessionsDir` (C3),
sessionsDir берётся из конфига; dcp-сессии реально в репо (10 json, e2e Test 1).

### C4. Secrets: расшифровка repo→local не реализована
**Файл:** `src/sync-engine.ts` (шаг 5)
**Суть:** `.env` шифруется и кладётся в `secrets/.env.enc` (local→repo), но
обратный путь отсутствует: на второй машине `secrets/.env.enc` никогда не
расшифровывается в локальный `.env`. Функция `decrypt`/`maybeDecrypt` в
crypto.ts есть, но не используется sync-engine'ом. Трек secrets
односторонний — на новой машине секреты не восстанавливаются.
**Статус:** ✅ исправлено — sync-engine расшифровывает `secrets/.env.enc` →
локальный `.env` при отсутствии локального; неверный ключ → ошибка в
result.errors, локальный файл не трогается (e2e Test 2).

---

## 🟠 Средние

### M1. Первичная синхронизация блокирует setup плагина (и запуск OpenCode)
**Файл:** `src/index.ts` (конец setup: `await safeSync(ps)`)
**Суть:** setup ждёт completе первичного sync. Все git-вызовы — `spawnSync` с
таймаутом 60 c; при недоступной сети fetch+pull+push могут блокировать setup до
~3 минут → OpenCode виснет на старте.
**Статус:** ✅ исправлено — первичный sync fire-and-forget (`void safeSync()`),
setup не блокируется.

### M2. Инструмент sync_push игнори неп запушенные коммиты
**Файл:** `src/index.ts` (tool `sync_push`)
**Суть:** Если `hasUncommitted === false`, инструмент отвечает «No uncommitted
changes to push» — но если предыдущий push упал (коммит есть, не запушен,
`hasUnpushed === true`), изменения так и не уедут на remote: инструмент
отказывается даже пытаться.
**Статус:** ✅ исправлено — `sync_push` проверяет и uncommitted, и unpushed
(rev-list @{upstream}..HEAD).

### M3. state.remoteCommit никогда не сохраняется
**Файл:** `src/sync-engine.ts` (шаг 1 и шаг 7)
**Суть:** После pull код грузит state, ставит `state.remoteCommit = HEAD`, но не
сохраняет. На шаге 7 грузится **свежий** state (без remoteCommit) и сохраняется —
значение из шага 1 потеряно. `remoteCommit` в state всегда пуст.
**Статус:** ✅ исправлено — единый state-объект на весь цикл; e2e подтверждает
`remoteCommit=d5bd9367` в state после пуша.

### M4. Watcher отбрасывает события о НОВЫХ файлах из fs.watch
**Файл:** `src/watcher.ts` (`collectChanges`)
**Суть:** Условие `prevHash !== undefined && prevHash !== currentHash` — для
нового файла (нет в hashIndex, `prevHash === undefined`) событие молча
отбрасывается. Новый файл попадает в синк только на следующем периодическом
скане (до 2 минут задержки), хотя fs.watch его уже поймал.
**Статус:** ✅ исправлено — новый файл (`prevHash === undefined`) порождает
событие 'add' и попадает в синк немедленно.

### M5. .env перешифровывается каждый цикл → spam коммитов
**Файл:** `src/sync-engine.ts` (шаг 5) + `src/crypto.ts`
**Суть:** `encrypt()` каждый раз генерирует случайный salt/iv → даже при
неизменном `.env` байты `.env.enc` отличаются → git видит изменение → коммит+push
каждый цикл синка на любой машине, где есть `.env`. Репо раздувается.
**Статус:** ✅ исправлено — в state хранится hash plaintext `.env`; `.env.enc`
перешифровывается только при реальном изменении (e2e Test 2: байты и mtime
`.env.enc` идентичны на повторном прогоне).

### M6. spawnSync блокирует event loop OpenCode (архитектурное ограничение)
**Файл:** `src/git.ts`
**Суть:** Все git-операции синхронные — на время sync (обычно 1–3 c, при плохой
сети до 60 c на команду) UI OpenCode подвисает. Полный перевод на async
(`execFile` + промисы) — механический рефакторинг ~30 мест вызова; высокий риск
引入 того самого класса багов (пропущенный await), который только что чинился
(commit ddeb1e2).
**Решение:** принять как известное ограничение; не рефакторить (см. PLAN.md).
**Статус:** ⚠️ документировано как ограничение

### M7. Удаления не распространяются; локально удалённые файлы «восстают»
**Файлы:** `src/session-sync.ts`, `src/workspace-sync.ts`
**Суть:** P0-4 заявлял «propagate deletions», но логики удалений нет ни там, ни
там. Файл, удалённый локально, воссоздаётся из репозитория при repo→local.
Полноценное распространение удалений между машинами требует tombstones: без них
удаление на машине A «ping-pong'ит» (B возвращает файл в репо → A воссоздаёт
локально) — бесконечный churn. Workspace лежит в OneDrive, где файлы могут
временно исчезать из представствия — автоматическое удаление из репо чревато
потерей данных.
**Решение:** не реализовывать авто-удаления; задокументировать ограничение
(удалять из sync-репозитория вручную при необходимости).
**Статус:** ⚠️ документировано как ограничение

---

## 🟡 Низкие

### L1. Мёртвый код
**Файлы:** `src/sync-engine.ts` (`isExcluded`, `NEVER_SYNC_PATTERNS` — определены,
никогда не вызываются), `src/git.ts` (`hasUnpushedCommits` — не используется,
getSyncStatus делает свой rev-list).
**Статус:** ✅ исправлено — мёртвый код удалён (`isExcluded`, `NEVER_SYNC_PATTERNS`,
`hasUnpushedCommits`).

### L2. config.ts игнорирует числовой polling.scanInterval
**Файл:** `src/config.ts` (`typeof pc.scanInterval === 'string'`)
**Суть:** Число (мс) молча отбрасывается, берётся дефолт 2m. `parseDuration`
числа поддерживает — приёмщик слишком узкий.
**Статус:** ✅ исправлено — `scanInterval` принимает string|number; тип в
`types.ts` обновлён.

### L3. Мусор в sync-репозитории (legacy прошлой версии плагина)
**Суть:** В корне репозитория закоммичены `.tools-registered`,
`.tools-registered-v1`, `.tools-registered-v1-1dc31d5e` (файловые маркеры
регистрации, заменены на WeakSet в P1-1); в рабочем дереве остался
неотслеживаемый `.sync-state.json` (state переехал в `.git/opencode-sync/`).
**Статус:** ✅ исправлено — маркеры удалены и закоммичены (commit c417551),
legacy `.sync-state.json` в корне удалён.

### L4. Тестовые артефакты в workspace попадают в sync-репозиторий
**Суть:** `pull-test.txt`, `push-test.txt`, `sync-test.txt`, `watcher-test.txt`,
`sync-test-file.txt` в корне workspace копируются в `workspace/` синк-репо и
засоряют его.
**Статус:** ✅ исправлено — артефакты удалены из workspace и sync-репо
(commit c417551).

### L5. Workspace-sync не исключает временные файлы SQLite
**Файл:** `src/workspace-sync.ts` (`ALWAYS_EXCLUDE`)
**Суть:** `*.db-wal`, `*.db-shm` — трансиентные файлы SQLite; их копирование в
репо бессмысленно и может дать битые снимки. Сам `*.db` НЕ исключаем (данные
пользователя), только wal/shm.
**Статус:** ✅ исправлено — `*.db-wal`, `*.db-shm` в `ALWAYS_EXCLUDE`.

### L6. Тест сессий с перепутанными аргументами (зеленеет случайно)
**Файл:** `tests/stability.test.ts` (тест «no backup created when overwriting
existing file»)
**Суть:** Вызов `syncSessions(repoDir, localDir, ...)` — аргументы перепутаны
(сигнатура `(localDir, repoDir, ...)`); тест проходит, потому что исходная
папка `sessions/` не существует и копирование не происходит вовсе. После
исправления C2/структуры сессий тест должен проверять реальное поведение.
**Статус:** ✅ исправлено — порядок аргументов в тестах приведён к сигнатуре.

---

## Новые баги, найденные при верификации (исправлены)

### N1. `.gitignore` синк-репо растёт на 1 пустую строку каждый цикл → spam-коммиты
**Файл:** `src/workspace-sync.ts` (`updateGitignore`)
**Суть:** index-based замена блока `existing.slice(0, startIdx) + blockContent +
existing.slice(endIdx + markerEnd.length)` INCLUDED символ новой строки,
терминирующий строку END-маркера → при каждой записи в репозиторий добавлялась
пустая строка → коммит+push каждый цикл даже без изменений файлов (наблюдено в
e2e: 1843→1844 при идентичном повторном прогоне; в живом репо накопилось
~10 000 пустых строк / 10 035 строк файла).
**Статус:** ✅ исправлено — line-based замена блока (идемпотентна, байт-в-байт);
`.gitignore` синк-репо очищен до одного managed-блока (commit d5bd936,
−10 002 строки); e2e: повторный прогон 1845→1845 коммитов.

### N2. Конфликт-копии утекают в sync-репозиторий
**Файлы:** `src/workspace-sync.ts` (`ALWAYS_EXCLUDE`, блок `.gitignore`),
`src/state.ts` (`.git/info/exclude`)
**Суть:** паттерн `.sync-conflict-*` матчит только имена, начинающиеся с
`.sync-conflict-`, а конфликт-копии именуются `<name>.sync-conflict-<ts>`
(например `a.txt.sync-conflict-1796487...`) → при local→repo конфликт-копия
копировалась в репо и распространялась на другие машины.
**Статус:** ✅ исправлено — паттерн `*.sync-conflict-*` во всех трёх местах
(mid-glob в `matchesExclude`, git-синтаксис в `.gitignore`/`.git/info/exclude`);
e2e: «conflict copies excluded from local->repo» — PASS.

---

## Операционные заметки (не баги кода)

### O1. В запущенном OpenCode закэширована СТАРАЯ версия плагина
Лог `%TEMP%/custom-sync-init.log` содержит сообщения старой версии (`SETUP
CALLED`, `transform entered`), тогда как актуальный `dist/index.js` пишет `SETUP
START`. ESM-модуль закэширован в памяти работающего процесса OpenCode — новый
код подхватится **только после ручного перезапуска OpenCode пользователем**
(перезапуск через shell запрещён: процесс не сможет открыть сам себя).

### O2. OneDrive: dehydrated-файлы
Файлы workspace, выгруженные OneDrive «в облако», при чтении могут triggering
скачивания или временной недоступности; ошибки копирования логируются и
повторяются на следующем цикле (copyWithRetry).Acceptable.

### O3. Конфиги machine-specific
`configs/opencode.json` содержит абсолютные пути (entry, workspaceRoot) — при
синке на другую машину файл перезаписывается последней машиной. Локальные
конфиги при этом НЕ трогаются (configs только local→repo). Ограничение
задокументировано; DEPLOY.md описывает ручную настройку новой машины.

---

## Проверено и признано корректным

- crypto.ts: AES-256-GCM, scrypt N=2^15 + maxMem, AAD, версионирование v1–v3,
  maybeDecrypt не глотает крипто-ошибки — ОК.
- git.ts: spawnSync с массивом аргументов (нет инъекций), GIT_CONFIG_COUNT для
  токена (не попадает в .git/config и не виден в process list),
  GIT_TERMINAL_PROMPT=0, таймаут 60 c — ОК (кроме M6).
- state.ts: атомарная запись (tmp+rename), lock с stale-cleanup, state внутри
  `.git/opencode-sync/` (не попадает в git status), machineId пер-машинный — ОК.
- Безопасность: в `opencode.json` нет секретов (только `apiKey: "local"` для
  локального провайдера) — коммит `configs/opencode.json` в репо безопасен.
  Токен GitHub и ключ шифрования — только в env (setx), в репо не попадают.
- Конфиг OpenCode: URL = custom-sync.git, кириллица в путях восстановлена,
  entry и workspaceRoot существуют — проверено.
- End-to-end синк (ручной прогон test-sync.mjs): pull ✅ 76 файлов ✅ push ✅,
  данные реально в GitHub (configs/opencode.json, workspace/, коммиты) — ОК.
- Финальный e2e (e2e-sync.mjs, 2026-12-05): реальный sync-цикл против
  custom-sync.git (pull→sessions→workspace→commit→push, идемпотентность без
  spam-коммитов, dcp-сессии в репо, remoteCommit в state) + синтетические
  проверки C1 (конфликты workspace), C4/M5 (secrets), N1 (идемпотентный
  .gitignore), N2 (исключение конфликт-копий) — ВСЕ проверки PASS.
- .gitignore в sync-репо: `*.enc` НЕ исключается (P0-6) — ОК.
- 53/53 тестов зелёные на момент обзора и после всех исправлений.