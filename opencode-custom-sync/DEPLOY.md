# Развёртывание opencode-custom-sync на новом компьютере

## Требования

- **OpenCode v2.3.2** (или новее) — установлен и запускается
- **Git** — доступен в PATH (проверьте: `git --version`)
- **PowerShell 5.1+** (Windows) или bash (Linux/macOS)

---

## Быстрый старт (PowerShell, Windows)

### Шаг 1: Скопируйте плагин

Склонируйте репозиторий плагина в нужное место:

```powershell
git clone https://github.com/SU-5-KsavvaZ/opencode-custom-sync.git "C:\Users\%USERNAME%\OneDrive\Документы\Проект по умолчанию\opencode-custom-sync"
cd "C:\Users\%USERNAME%\OneDrive\Документы\Проект по умолчанию\opencode-custom-sync"
```

Или скопируйте вручную содержимое папки `opencode-custom-sync/`.

### Шаг 2: Установите зависимости

```powershell
cd opencode-custom-sync
npm install
npm run build
```

### Шаг 3: Настройте переменные окружения

Откройте **системные переменные** (или добавьте в PowerShell profile):

```powershell
# GitHub token для git-операций
$env:SYNC_GITHUB_TOKEN = "ВАШ_GITHUB_PAT_ТОКЕН"

# Ключ шифрования (base64, 32 байта)
$env:SYNC_ENCRYPTION_KEY = "ВАШ_BASE64_КЛЮЧ_32_БАЙТА"
```

Для постоянного сохранения:
```powershell
# Для текущего пользователя
[Environment]::SetEnvironmentVariable('SYNC_GITHUB_TOKEN', 'ВАШ_GITHUB_PAT_ТОКЕН', 'User')
[Environment]::SetEnvironmentVariable('SYNC_ENCRYPTION_KEY', 'ВАШ_BASE64_КЛЮЧ_32_БАЙТА', 'User')
```

### Шаг 4: Создайте файл `opencode.json`

Создайте (или отредактируйте) файл `~/.config/opencode/opencode.json`:

```json
{
  "plugins": {
    "paths": ["~/.config/opencode/plugins"]
  },
  "openCodeDir": "~/.config/opencode",
  "localDataDir": "~/.local/share/opencode",
  "workspaceRoot": "C:\\Users\\%USERNAME%\\OneDrive\\Документы\\Проект по умолчанию",
  "sync": {
    "repo": {
      "url": "https://github.com/SU-5-KsavvaZ/opencode-custom-sync.git",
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
      "workspace": {
        "include": ["./"],
        "exclude": ["node_modules/", "*.exe", "dist/", "*.db", "*.db-wal", "*.db-shm"]
      }
    },
    "conflict": {
      "strategy": "keep-local",
      "onUnresolvable": "keep-local"
    },
    "polling": {
      "enabled": true,
      "scanInterval": "2m"
    },
    "autoPull": true,
    "autoPush": true
  }
}
```

### Шаг 5: Настройте плагин

Скопируйте плагин в директорию автозагрузки OpenCode:

```powershell
# Создайте директорию плагинов
$pluginDir = "$env:USERPROFILE\.config\opencode\plugins"
New-Item -ItemType Directory -Force -Path "$pluginDir\custom-sync" | Out-Null

# Скопируйте файлы плагина
Copy-Item "C:\Users\$env:USERNAME\OneDrive\Документы\Проект по умолчанию\opencode-custom-sync\src\*.ts" `
  -Destination "$pluginDir\custom-sync\"

# Создайте manifest
@'
{
  "name": "custom-sync",
  "version": "0.1.0",
  "type": "module"
}
'@ | Set-Content "$pluginDir\custom-sync\package.json" -Encoding UTF8
```

### Шаг 6: Запустите OpenCode

Перезапустите OpenCode. Плагин должен:
1. Автоматически обнаружить `.ts` файлы в `~/.config/opencode/plugins/custom-sync/`
2. Инициировать git-репозиторий в `~/.local/share/opencode/.opencode-sync/`
3. Выполнить pull из удалённого репозитория
4. Синхронизировать файлы

### Шаг 7: Проверьте статус

В Code Mode выполните:
```
sync_status
```

Должно показать:
```
Last sync: <дата>
Pending changes: 0
Uncommitted: No
Unpushed: No
Git available: Yes
```

---

## Альтернатива: setup.ps1 (автоматическая установка)

```powershell
cd "C:\Users\%USERNAME%\OneDrive\Документы\Проект по умолчанию\opencode-custom-sync"
.\setup.ps1 -RepoUrl "https://github.com/SU-5-KsavvaZ/opencode-custom-sync.git" -EncryptionKey "ВАШ_BASE64_КЛЮЧ_32_БАЙТА"
```

---

## Диагностика

### Плагин не загружается

1. Проверьте путь к плагину: `~/.config/opencode/plugins/custom-sync/*.ts`
2. Проверьте лог инициализации: `~\AppData\Local\Temp\custom-sync-init.log`
3. Убедитесь, что OpenCode v2.3.2+ (auto-discovery `.ts` работает)

### Ошибки git auth

1. Проверьте токен: `git -C ~/.local/share/opencode/.opencode-sync ls-remote origin`
2. Убедитесь, что `SYNC_GITHUB_TOKEN` установлена
3. Лог git: смотрите вывод OpenCode в Code Mode

### Проблемы с шифрованием

1. Ключ **обязательно** из env, а не из конфига
2. Проверьте: `[Environment]::GetEnvironmentVariable('SYNC_ENCRYPTION_KEY', 'User')`
3. Ключ должен быть base64, ровно 32 байта

---

## Структура файлов на новом компьютере

```
~/.config/opencode/
├── opencode.json              # Основной конфиг OpenCode + sync
└── plugins/
    └── custom-sync/
        ├── *.ts               # Источники плагина
        └── package.json       # manifest

~/.local/share/opencode/
├── .opencode-sync/            # Git-репозиторий синхронизации
│   ├── .git/
│   │   ├── opencode-sync/     # State файлы (внутри .git — не коммитятся)
│   │   │   └── .sync-state.json
│   │   └── info/
│   │       └── exclude        # Паттерны exclude для git
│   ├── configs/
│   │   ├── opencode.json      # Синхронизированный конфиг
│   │   └── AGENTS.md
│   ├── secrets/
│   │   └── .env.enc           # Зашифрованные секреты
│   └── sessions/
│       ├── session/
│       ├── message/
│       └── part/
└── sync-machine-id            # UUID машины (не синхронизируется)
```

---

## Troubleshooting

### `sync_pull` — Authentication failed

```powershell
# Проверьте токен
git -C "$env:USERPROFILE\.local\share\opencode\.opencode-sync" \
    -c http.extraHeader="Authorization: Basic $(['convertTo-base64'])([Convert]::ToBase64String([Text.Encoding]::ASCII.GetBytes('x-access-token:' + $env:SYNC_GITHUB_TOKEN)))" \
    ls-remote origin

# Должно показать branches/tags
```

### Сброс синхронизации

```
sync_reset
sync_pull
```

Это удалит локальное состояние sync и выполнит полный pull из репозитория.

### Ручная синхронизация

```
sync_push    # Закоммитить и запушить локальные изменения
sync_pull    # Запушить + сделать pull
sync_status  # Показать статус
sync_reset   # Сбросить состояние sync
```
