# opencode-custom-sync

Кросс-платформенный плагин синхронизации для OpenCode V2. Автоматически синхронизирует среду OpenCode между машинами через Git-репозиторий.

## Возможности

- **Конфиги** — синхронизация `opencode.json`, `AGENTS.md`
- **Секреты** — `.env` файлы с AES-256-GCM шифрованием
- **Сессии** — SQLite базы данных и storage директории
- **Workspace** — рабочая директория с include/exclude patterns
- **Гиридный watcher** — fs.watch + периодический scan для Windows (ловит новые файлы)
- **Без циклов перезагрузок** — guard против catalog refresh loops
- **Exclude plugin dir** — `opencode-custom-sync/` исключён из workspace sync
- **Инструменты** — pull, push, status, reset через Code Mode

## Установка

### Автоматическая установка (Windows)

```powershell
# Склонируйте и запустите setup
git clone https://github.com/USER/repo.git opencode-custom-sync
cd opencode-custom-sync
.\setup.ps1 -RepoUrl "https://github.com/USER/repo.git" -EncryptionKey "ваш_ключ"
```

### Ручная установка

```bash
cd opencode-custom-sync
npm install
npm run build
```

### 2. Настройте Git-репозиторий

Создайте публичный или приватный репозиторий на GitHub и инициализируйте его:

```bash
git init my-sync-repo
cd my-sync-repo
mkdir configs sessions workspace
git add .
git commit -m "Initial"
git push origin main
```

### 3. Сгенерируйте ключ шифрования

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

Сохраните ключ! Он нужен на каждой машине.

### 4. Настройте переменные окружения

```powershell
# Windows (PowerShell)
$env:SYNC_GITHUB_TOKEN = "ghp_your_token_here"
$env:SYNC_ENCRYPTION_KEY = "your_base64_key_here"
```

### 5. Добавьте плагин в opencode.jsonc

```jsonc
{
  "plugins": [{
    "package": "./opencode-custom-sync",
    "config": {
      "repo": {
        "url": "https://github.com/USER/my-sync-repo",
        "branch": "main"
      },
      "auth": {
        "method": "token"
      },
      "encryption": {
        "method": "aes-256-gcm"
      },
      "tracks": {
        "configs": true,
        "secrets": true,
        "sessions": true,
        "sessionsDir": "~/.local/share/opencode/storage",
        "workspace": {
          "include": ["./"],
          "exclude": ["node_modules/", "*.exe", "*.o", ".git/"]
        }
      },
      "polling": {
        "enabled": true,
        "scanInterval": "2m"
      },
      "autoPull": true,
      "autoPush": true
    }
  }]
}
```

## Использование

### Автоматическая синхронизация

Плагин автоматически отслеживает изменения файлов через `fs.watch` (с debounce 1 сек) и периодический scan (интервал настраивается через `polling.scanInterval`, по умолчанию 2 мин).

### Инстументы (Code Mode)

Инструменты вызываются через Code Mode, а не через slash-команды:

| Инструмент | Описание |
|------------|----------|
| `sync_pull` | Загрузить последние изменения из репозитория |
| `sync_push` | Закоммитить и отправить локальные изменения |
| `sync_status` | Показать статус синхронизации |
| `sync_reset` | Сбросить состояние синхронизации |

## Структура репозитория

```
my-sync-repo/
├── .gitignore
├── .sync-state.json          ← Метаданные синхронизации
├── configs/
│   ├── opencode.json
│   └── AGENTS.md
├── secrets/
│   └── .env.enc              ← Зашифрованный .env
├── sessions/
│   └── (SQLite базы данных)
├── workspace/
│   └── (файлы из рабочей директории)
└── opencode-custom-sync/     ← Исключён из workspace sync
    └── (исходный код плагина)
```

## Безопасность

1. **Шифрование** — файлы в `secrets/` шифруются AES-256-GCM
2. **Токен** — GitHub token только из env var или `auth.token`, НЕ хранится в конфиге
3. **Ключ шифрования** — ТОЛЬКО из env var или `encryption.key`, НЕ хранится в конфиге

## Ограничения

- **>2 машин** — Не поддерживает распределённый merge для более чем 2 машин
- **SQLite WAL** — На Windows WAL файл может блокироваться
- **Workspace** — Медленная синхронизация для больших проектов (>1000 файлов)

## Структура проекта

```
opencode-custom-sync/
├── package.json
├── tsconfig.json
├── setup.ps1               ← Установка на новую машину
├── README.md
├── src/
│   ├── index.ts          ← Плагин entry point
│   ├── config.ts         ← Парсинг конфига
│   ├── watcher.ts        ← Файловые наблюдатели (fs.watch + scan)
│   ├── sync-engine.ts    ← Ядро (git pull/push/merge)
│   ├── crypto.ts         ← AES-256-GCM
│   ├── session-sync.ts   ← Синхронизация сессий
│   ├── workspace-sync.ts ← Workspace с excludes
│   ├── state.ts          ← Управление состоянием
│   └── types.ts          ← Общие типы
└── dist/                  ← Скомпилированный JS
```

## Разработка

```bash
npm install        # Зависимости
npm run build      # Компиляция TypeScript
```

## Лицензия

MIT
