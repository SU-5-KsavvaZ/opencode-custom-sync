# Task: Создать кросс-платформенный плагин синхронизации для OpenCode V2

## Контекст

Нужен плагин для OpenCode V2, который автоматически синхронизирует полную среду OpenCode между машинами через Git-репозиторий.

**Почему не готовые решения:**
- `opencode-synced` (@ihildy) — V2 совместим, но имеет Windows баг (`shellQuote` использует `'` вместо `""`, ломает git-команды)
- `@opencode-sync/opencode-sync` — использует V1 API плагинов, не совместим с V2
- `opencode-sync-plugin` (wayne) — синхронизирует только историю сессий, не конфиги и не workspace

**Что нужно:** написать свой плагин с нуля на Node.js, который работает на всех платформах без shell-вызовов.

---

## Что должен делать плагин

Синхронизировать между машинами:
1. **Конфиги** — `opencode.json`, `opencode.jsonc`, `AGENTS.md`, `.env`
2. **Секреты** — `.env`, ключи, токены (AES-256-GCM шифрование в репозитории)
3. **Сессии** — `opencode.db`, `storage/session/`, `storage/message/`, `storage/part/`
4. **Workspace** — рабочая директория пользователя (с include/exclude patterns)
5. **Extra paths** — произвольные директории из конфига

Автоматический двухсторонний синх при изменениях файлов. Ручные инструменты для pull/push/status/reset.

---

## Архитектура

```
┌──────────────┐    git push/pull    ┌──────────────┐
│  Machine A   │ ◄────────────────► │  Machine B   │
│  OpenCode    │                     │  OpenCode    │
│  Plugin      │                     │  Plugin      │
└──────┬───────┘                     └──────┬───────┘
       │                                    │
       │ watch (fsnotify / polling)         │ watch (fsnotify / polling)
       ▼                                    ▼
  change detector                      change detector
       │                                    │
       │ resolve conflicts                 │ resolve conflicts
       ▼                                    ▼
       └─────────── git commit/pull ───────┘
```

**Ключевые решения:**
- **Бэкенд:** Git (GitHub/GitLab) — free, private-by-default
- **Trigger:** fs.watch + polling (не зависит от model tool calls)
- **Conflict resolution:** JSON deep merge, last-write-wins для бинарников
- **Шифрование:** AES-256-GCM для секретов
- **Платформа:** чистый Node.js, БЕЗ shell-вызовов (кроссплатформенно)

---

## API плагина (V2)

```typescript
import { Plugin } from '@opencode/plugin';

export default Plugin.define({
  id: 'custom-sync',
  setup: async (ctx) => {
    // 1. Read config from ctx.config or file
    // 2. Start file watcher on tracked dirs
    // 3. On change: detect, resolve, git commit/push
    // 4. On pull: detect, resolve, write files
    // 5. Register tools for manual sync
  }
});
```

**Важно:** использовать ТОЛЬКО V2 API. Не использовать V1 `export default async function`.

---

## Конфиг (в `opencode.jsonc` → `plugins`)

```jsonc
{
  "plugins": [{
    "id": "custom-sync",
    "config": {
      "repo": {
        "url": "https://github.com/USER/REPO",
        "branch": "main"
      },
      "auth": {
        "method": "token",
        "token": "{env:SYNC_GITHUB_TOKEN}"
      },
      "encryption": {
        "method": "aes-256-gcm",
        "key": "{env:SYNC_ENCRYPTION_KEY}"
      },
      "tracks": {
        "configs": true,
        "secrets": true,
        "sessions": true,
        "sessionsDir": "~/.local/share/opencode/storage",
        "workspace": {
          "include": ["./"],
          "exclude": ["node_modules/", "*.exe", "*.o", ".git/"]
        },
        "extraPaths": [
          { "path": "/absolute/path/to/workspace", "type": "config" }
        ]
      },
      "conflict": {
        "strategy": "merge",
        "onUnresolvable": "keep-local"
      },
      "polling": {
        "enabled": true,
        "interval": "30s"
      },
      "autoPull": true,
      "autoPush": true
    }
  }]
}
```

---

## Реализация — 8 модулей

### 1. `src/config.ts` — парсинг конфига
- Валидация schema конфига
- Resolve env vars: `{env:VAR}` → `process.env.VAR`
- Expand `~` → `os.homedir()`
- Compute watch list из config
- Export: `loadConfig(configDir, userConfig)` → `SyncConfig`

### 2. `src/watcher.ts` — файловые наблюдатели
- `fs.watch` для каждой директории из watch list
- Debounce 500ms (batch changes)
- Track SHA-256 хеши файлов для обнаружения реальных изменений
- Ignore: `.git/`, `.sync-state.json`, `.opencode-synced/`, бинарники
- Handle Windows UNC paths и кириллицу (UTF-8 filenames)
- Export: `startWatcher(paths, onChange)` → `stop()`

### 3. `src/sync-engine.ts` — ядро синхронизации
```
git pull --ff-only
→ git diff --name-status HEAD..origin/main (список изменённых файлов)
→ для каждого файла: сравнить local hash vs remote hash
→ определить: local-only, remote-only, both-changed, no-change
→ conflict: both changed → JSON deep merge или last-write-wins
→ git add -A
→ git commit -m "sync: auto-sync"
→ git push
```

- Использовать `child_process.spawn` для git (не shell)
- Обработка конфликтов git merge (файлы в conflicted state)
- Export: `sync(engine: SyncEngine)` → `SyncResult`

### 4. `src/crypto.ts` — шифрование секретов
- AES-256-GCM шифрование для файлов в `secrets/`
- Ключ из `SYNC_ENCRYPTION_KEY` env
- Формат зашифрованного файла:
  ```json
  { "v": 1, "iv": "base64", "ct": "base64", "tag": "base64" }
  ```
- Авто-расшифровка при pull, авто-шифровка при push
- Не шифровать обычные конфиги (opencode.json) и сессии
- Export: `encrypt(text, key)`, `decrypt(obj, key)`

### 5. `src/session-sync.ts` — синхронизация сессий
- Копировать `opencode.db` (SQLite) + `.db-wal` + `.db-shm`
- Копировать `storage/session/`, `storage/message/`, `storage/part/`
- Конфликт: merge по `updated_at` timestamp
- Не удалять сессии из remote (только добавлять новые)
- Retry 3x при блокировке `.db-wal` файла (Windows)
- Export: `syncSessions(localDir, repoDir, strategy)`

### 6. `src/workspace-sync.ts` — рабочая директория
- Релятивные пути относительно корня репо
- `.gitignore` в корне репо для excludes
- Поддиректории как директории внутри `workspace/`
- Не синхронизировать: `node_modules/`, `*.exe`, `*.o`, `*.dll`, `*.so`
- Ignore patterns как в `.gitignore`
- Export: `syncWorkspace(workspaceDir, repoDir, config)`

### 7. `src/conflict.ts` — разрешение конфликтов
```typescript
function resolveConflict(type: ChangeType, local: FileData, remote: FileData): Resolution
```
- `none changed` → `{ action: 'skip' }`
- `local only` → `{ action: 'accept', data: local }`
- `remote only` → `{ action: 'accept', data: remote }`
- `both changed, JSON` → `{ action: 'merge', data: deepMerge(local, remote) }` (prefer local on key conflict)
- `both changed, binary` → `{ action: 'warn', data: local }`
- `both changed, non-mergeable` → `{ action: 'backup', data: local, backup: remote }`

### 8. `src/tools.ts` — ручные инструменты
Регистрирует 4 tool в OpenCode:
- `sync_pull` — pull latest из remote, применить к local (без push)
- `sync_push` — commit + push local изменений в remote (без pull)
- `sync_status` — показать статус: изменённые файлы, статус remote/local
- `sync_reset` — сбросить `.sync-state.json`, пересчитать хеши

---

## Структура репозитория (на стороне git)

```
opencode-sync-repo/
├── .gitignore
├── .sync-state.json          ← metadata (last synced hash, machine id)
├── configs/
│   ├── opencode.json
│   └── AGENTS.md
├── secrets/
│   ├── opencode.json.enc     ← зашифрованная версия
│   └── *.enc
├── sessions/
│   ├── opencode.db
│   ├── opencode.db-wal
│   ├── opencode.db-shm
│   ├── session/
│   ├── message/
│   └── part/
├── workspace/
│   └── (files from workspace)
└── extra/
    └── (extra paths from config)
```

---

## Безопасность

1. **Шифрование:** Все файлы в `secrets/` шифруются AES-256-GCM перед записью в git
2. **Токен:** GitHub token ТОЛЬКО из env var (`SYNC_GITHUB_TOKEN`), НЕ хранить в конфиге
3. **Ключ шифрования:** ТОЛЬКО из env var (`SYNC_ENCRYPTION_KEY`), НЕ хранить в конфиге
4. **Клонирование:** Новый клон требует ключ шифрования для расшифровки секретов
5. **.gitignore:** Исключить `.sync-state.json`, бинарники, node_modules

**Генерация ключа:**
```bash
openssl rand -base64 32 > SYNC_KEY
# Или: node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

---

## Обработка edge cases (ОБЯЗАТЕЛЬНО)

| Случай | Поведение |
|--------|-----------|
| Машина оффлайн | Queue изменения, push когда сеть доступна |
| Ручной git push другой машиной | Pull при следующем poll, merge изменений |
| Конфликт сессий | Merge по `updated_at` timestamp (не удалять старые) |
| Файл удалён локально | Удалить в repo (если не в exclude list) |
| Файл удалён в repo | Удалить локально (если не в exclude list) |
| Бинарник изменён | Warn, оставить local версию |
| Невозможно merge JSON | Создать `.sync-conflict-local` и `.sync-conflict-remote` backup, оставить local |
| Блокировка SQLite (.db-wal) | Retry 3x с delay 1s, затем warn + skip |
| Windows path separators | Normalize `\` → `/` для git index |
| Кириллица в именах файлов | Использовать UTF-8, не ломать file paths |
| Git conflict state | Прервать push, warn, предложить `sync_reset` |

---

## Структура проекта

```
opencode-custom-sync/
├── package.json
├── tsconfig.json
├── src/
│   ├── index.ts          ← Plugin.define export
│   ├── config.ts         ← парсинг конфига
│   ├── watcher.ts        ← fs.watch + debounce
│   ├── sync-engine.ts    ← git pull/push/merge
│   ├── crypto.ts         ← AES-256-GCM
│   ├── session-sync.ts   ← SQLite + storage sync
│   ├── workspace-sync.ts ← workspace with excludes
│   ├── conflict.ts       ← conflict resolution
│   └── tools.ts          ← sync_pull, sync_push, etc.
├── tests/
│   ├── config.test.ts
│   ├── crypto.test.ts
│   ├── conflict.test.ts
│   └── e2e.test.ts
└── README.md
```

**package.json:**
```json
{
  "name": "opencode-custom-sync",
  "version": "0.1.0",
  "main": "dist/index.js",
  "scripts": {
    "build": "tsc",
    "test": "vitest run",
    "test:e2e": "vitest run --config vitest.e2e.config.ts"
  },
  "dependencies": {},
  "devDependencies": {
    "typescript": "^5.0.0",
    "vitest": "^1.0.0"
  }
}
```

**Без внешних зависимостей** — использовать только встроенный Node.js: `fs`, `crypto`, `child_process`, `path`, `os`, `events`.

---

## Требования к качеству

1. **Код:** TypeScript, строгая типизация, ES modules
2. **Тесты:** Unit тесты для config, crypto, conflict. E2E тест для sync между двумя директориями
3. **Логирование:** консоль.log с уровнями [info], [warn], [error]
4. **Error handling:** try/catch на всех асинхронных операциях, graceful degradation
5. **Платформы:** Windows (PowerShell/CMD), macOS (zsh), Linux (bash)

---

## Steps

1. Создать структуру проекта (package.json, tsconfig, src/)
2. Реализовать `config.ts` — парсинг + валидация
3. Реализовать `crypto.ts` — AES-256-GCM шифрование
4. Реализовать `conflict.ts` — разрешение конфликтов
5. Реализовать `watcher.ts` — файловые наблюдатели
6. Реализовать `session-sync.ts` — синх сессий
7. Реализовать `workspace-sync.ts` — sync workspace
8. Реализовать `sync-engine.ts` — ядро (git pull/push/merge)
9. Реализовать `tools.ts` — ручные инструменты
10. Собрать всё в `index.ts` (Plugin.define export)
11. Написать тесты (unit + e2e)
12. Написать README.md с инструкциями

---

## Ограничения

- Не поддерживает >2 машин одновременно (нет distributed merge)
- SQLite WAL файл может блокироваться на Windows (retry + warn)
- Git history растёт с каждым push (нет gc) — warn в README
- Workspace sync может быть медленным для больших проектов (>1000 файлов)
