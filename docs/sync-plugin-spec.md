# OpenCode Sync Plugin — Спецификация

## Что делает

Синхронизирует полную среду OpenCode между машинами: конфиги, секреты, историю сессий, рабочую директорию, skills, agents. Автоматический двухсторонний синх при изменениях.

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

## Ключевые решения

| Решение | Вариант | Почему |
|---------|---------|--------|
| **Бэкенд** | Git (GitHub/GitLab) | Free, private-by-default, git history = conflict resolution |
| **Trigger** | File watcher + poll | Не зависит от model tool calls, работает автономно |
| **Conflict resolution** | Last-write-wins + merge для JSON | Простота + правильная обработка вложенных объектов |
| **Секреты** | AES-256-GCM шифрование в репозитории | Прозрачность для git, конфиденциальность данных |
| **Session sync** | SQLite + WAL + directory sync | opencode.db + storage/* |
| **Платформа** | Node.js + fs.watch/fs.readFile | Кроссплатформенно, встроено в OpenCode runtime |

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
    // 5. Register tool for manual sync (sync/merge)
  }
});
```

## Конфиг (`opencode.jsonc` → `plugins`)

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

## Реализация — модули

### 1. `config.ts` — парсинг конфига
- Validate config schema
- Resolve env vars (`{env:VAR}` syntax)
- Expand `~` to `os.homedir()`
- Compute watch list from config

### 2. `watcher.ts` — файловые наблюдатели
- `fs.watch` для каждой директории
- Debounce 500ms (batch changes)
- Track file hashes (SHA-256) для обнаружения реальных изменений
- Ignore `.git/`, `.sync-state.json`, `.opencode-synced/`
- Handle Windows UNC paths и кириллицу

### 3. `sync-engine.ts` — ядро синхронизации
- `git pull --ff-only` → detect remote changes
- `git diff --name-status HEAD..origin/main` → список изменённых файлов
- Для каждого файла: прочитать local и remote hash, определить кто изменился
- Конфликт: оба изменились → JSON deep merge или last-write-wins
- `git add` + `git commit -m "sync: auto-sync"` + `git push`

### 4. `crypto.ts` — шифрование секретов
- AES-256-GCM для файлов в `secrets/`
- Ключ из `SYNC_ENCRYPTION_KEY` env
- Формат: `{ "v": 1, "iv": "...", "ct": "..." }`
- Авто-расшифровка при pull, авто-шифровка при push
- Не шифровать: opencode.json (конфиг, не секреты), сессии (тоже конфид.)

### 5. `session-sync.ts` — синх сессий
- Копировать `opencode.db` (SQLite) с блокировкой `.db-wal` / `.db-shm`
- Копировать `storage/session/`, `storage/message/`, `storage/part/`
- Конфликт сессий: merge по `updated_at` timestamp
- Не удалять сессии из remote (только добавлять новые)

### 6. `workspace-sync.ts` — рабочая директория
- Релятивные пути относительно корня репо
- `.gitignore` в корне репо для excludes
- Поддиректории как директории репозитория
- Не синхронизировать бинарники (exe, o, dll)

### 7. `conflict.ts` — разрешение конфликтов
- `none changed` → skip
- `local only` → accept local
- `remote only` → accept remote
- `both changed, JSON` → deepMerge(local, remote), prefer `local` on key conflict
- `both changed, binary` → keep local, warn
- `both changed, non-mergeable` → create `.sync-conflict` backup + keep local

### 8. `tools.ts` — ручные инструменты
- `sync_pull` — pull только (без push)
- `sync_push` — push только (без pull)
- `sync_status` — показать статус и изменённые файлы
- `sync_reset` — сбросить локальное состояние

## Структура репозитория

```
opencode-sync-repo/
├── .gitignore
├── .sync-state.json          ← metadata (last synced hash, machine id)
├── configs/
│   ├── opencode.json
│   ├── opencode-synced.jsonc ← если используется для доп. конфига
│   └── AGENTS.md
├── secrets/
│   ├── opencode.json.enc     ← зашифрованная версия opencode.json
│   ├── .env
│   └── *.enc
├── sessions/
│   ├── opencode.db
│   ├── opencode.db-wal
│   ├── opencode.db-shm
│   ├── session/
│   ├── message/
│   └── part/
├── workspace/
│   ├── (files from workspace)
│   └── ...
└── extra/
    └── (extra paths from config)
```

## Безопасность

1. **Шифрование**: Все секреты шифруются AES-256-GCM перед записью в git
2. **Токен**: GitHub token в env var, НЕ в конфиге
3. **Ключ шифрования**: В env var `SYNC_ENCRYPTION_KEY`, генерировать `openssl genpkey -algorithm RSA -out key.pem 2048`
4. **Клонирование**: Новый клон требует ключ шифрования для расшифровки
5. **.gitignore**: Исключить `.sync-state.json`, `.opencode-synced/`, бинарники

## Обработка edge cases

| Случай | Поведение |
|--------|-----------|
| Машина оффлайн | Queue changes, push when online |
| Ручной git push другой машиной | Pull on next poll, merge |
| Конфликт сессий | Merge по timestamp |
| Файл удалён локально | Удалить в repo (если не в exclude) |
| Файл удалён в repo | Удалить локально (если не в exclude) |
| Бинарник изменён | Warn, keep local |
| Невозможно merge JSON | Backup `.sync-conflict-*`, keep local |
| Блокировка SQLite | `.db-wal` polling + retry 3x |
| Windows path separators | Normalize `\` → `/` для git |

## Dev setup

```bash
# 1. Создать репозиторий
gh repo create opencode-sync --private
gh auth login  # GitHub token

# 2. Сгенерировать ключ шифрования
openssl genpkey -algorithm RSA -outkey.pem 2048
# Или для симметричного:
openssl rand -base64 32 > SYNC_KEY

# 3. Настроить env
export SYNC_GITHUB_TOKEN="ghp_xxx"
export SYNC_ENCRYPTION_KEY="$(cat SYNC_KEY)"

# 4. Инициализация
git init
git add .
git commit -m "init: sync repo"
git push -u origin main
```

## Testing

```bash
# Unit tests
npm test

# E2E test: два терминала, два конфига, изменить файл в одном → проверить синх
npx vitest run --config vitest.e2e.config.ts

# Конфликт: создать разные изменения в обоих машинах → запустить merge
```

## Deployment

```bash
# npm publish
npm pack
# или
npm publish --access public
```

## Пример использования

```
# Автоматический: изменения в opencode.json → 30s → pull/push
# Ручной: вызвать в чате → /tools sync_pull
# Ручной: /tools sync_status → покажет "3 файла изменены"
# Ручной: /tools sync_reset → сбросить .sync-state.json
```

## Ограничения

- Не поддерживает >2 машин одновременно (нет distributed merge)
- SQLite WAL файл может блокироваться на Windows
- Git history grows с каждым push (нет gc)
- Workspace sync может быть медленным для больших проектов
