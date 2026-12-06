# ============================================================
# Настройка синхронизации OpenCode на новом устройстве
# ============================================================
# Запусти от имени пользователя (не admin) в PowerShell
# ============================================================

$ErrorActionPreference = "Stop"

Write-Host "========================================" -ForegroundColor Cyan
Write-Host "  OpenCode Sync — Setup Script" -ForegroundColor Cyan
Write-Host "========================================" -ForegroundColor Cyan
Write-Host ""

# --- 1. Проверка Git ---
Write-Host "[1/6] Проверка Git..." -ForegroundColor Yellow
try {
    $gitVersion = git --version
    Write-Host "  OK: $gitVersion" -ForegroundColor Green
} catch {
    Write-Host ""
    Write-Host "ERROR: Git не найден!" -ForegroundColor Red
    Write-Host "Установи Git с https://git-scm.com/download/win" -ForegroundColor Red
    Write-Host "После установки запусти этот скрипт заново." -ForegroundColor Red
    exit 1
}

# --- 2. Проверка OpenCode ---
Write-Host "[2/6] Проверка OpenCode..." -ForegroundColor Yellow
try {
    $opencodeVersion = opencode --version
    Write-Host "  OK: $opencodeVersion" -ForegroundColor Green
} catch {
    Write-Host ""
    Write-Host "ERROR: OpenCode не найден в PATH!" -ForegroundColor Red
    Write-Host "Установи OpenCode: https://opencode.ai" -ForegroundColor Red
    Write-Host "После установки добавь в PATH и запусти этот скрипт заново." -ForegroundColor Red
    exit 1
}

# --- 3. GitHub Token ---
Write-Host "[3/6] Проверка GITHUB_TOKEN..." -ForegroundColor Yellow

# Берём только из SYNC_GITHUB_TOKEN (переменная окружения)
$token = $env:SYNC_GITHUB_TOKEN

if (-not $token) {
    Write-Host ""
    Write-Host "Вставь свой GitHub PAT (Personal Access Token) с scope 'repo':" -ForegroundColor Yellow
    Write-Host "Создать: https://github.com/settings/tokens" -ForegroundColor Yellow
    Write-Host "Тип: Fine-grained token, Repository access: custom (только custom-sync)" -ForegroundColor Yellow
    Write-Host "Или Classic token с правами repo" -ForegroundColor Yellow
    Write-Host ""

    $token = Read-Host "GitHub PAT"

    if (-not $token -or $token -eq "") {
        Write-Host "ERROR: Токен обязателен!" -ForegroundColor Red
        exit 1
    }

    # Сохраняем токен в переменную окружения для текущей сессии
    [Environment]::SetEnvironmentVariable("SYNC_GITHUB_TOKEN", $token, "User")
    $env:SYNC_GITHUB_TOKEN = $token
    Write-Host "  Токен сохранён в переменную окружения" -ForegroundColor Green
} else {
    Write-Host "  OK: Токен найден" -ForegroundColor Green
}

# Проверяем токен
Write-Host "  Проверка токена..." -NoNewline
try {
    $response = Invoke-WebRequest -Uri "https://api.github.com/user" -Headers @{"Authorization" = "token $token"; "User-Agent" = "opencode-sync"} -UseBasicParsing -ErrorAction Stop
    $login = ($response.Content | ConvertFrom-Json).login
    Write-Host " OK ($login)" -ForegroundColor Green
} catch {
    Write-Host " FAILED" -ForegroundColor Red
    Write-Host "  Проверь токен на: https://github.com/settings/tokens" -ForegroundColor Red
    exit 1
}

# --- 4. Пути ---
Write-Host "[4/6] Настройка путей..." -ForegroundColor Yellow

# ВАЖНО: не используем $home — это read-only automatic variable в PowerShell 7
$userProfile = $env:USERPROFILE
# Path.Combine вместо Join-Path с несколькими вложенными путями — совместимо с PS 5.1
$localDataDir = [System.IO.Path]::Combine($userProfile, ".local", "share", "opencode")
$repoDir = Join-Path $localDataDir ".opencode-sync"
$configDir = [System.IO.Path]::Combine($userProfile, ".config", "opencode")

Write-Host "  Данные: $localDataDir" -ForegroundColor White
Write-Host "  Репозиторий: $repoDir" -ForegroundColor White
Write-Host "  Конфиги: $configDir" -ForegroundColor White

# Создаём директории
New-Item -ItemType Directory -Force -Path $localDataDir | Out-Null
New-Item -ItemType Directory -Force -Path $repoDir | Out-Null
New-Item -ItemType Directory -Force -Path $configDir | Out-Null

# --- 5. Клонируем data-репозиторий ---
Write-Host "[5/6] Репозиторий..." -ForegroundColor Yellow

# Авторизация через http.extraHeader — токен НЕ сохраняется в .git/config.
# (Плагин в рантайме аутентифицируется сам, через SYNC_GITHUB_TOKEN.)
$basic = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes("x-access-token:$token"))

if (Test-Path (Join-Path $repoDir ".git")) {
    Write-Host "  УЖЕ есть git-репо. Обновляем..." -ForegroundColor Yellow
    Push-Location $repoDir
    try {
        git -c "http.extraHeader=Authorization: Basic $basic" fetch origin
        git reset --hard origin/main
        Write-Host "  OK: Репозиторий обновлён" -ForegroundColor Green
    } finally {
        Pop-Location
    }
} else {
    Write-Host "  Клонируем custom-sync..." -ForegroundColor Yellow
    try {
        git -c "http.extraHeader=Authorization: Basic $basic" clone https://github.com/SU-5-KsavvaZ/custom-sync.git $repoDir
        Write-Host "  OK: Репозиторий склонирован" -ForegroundColor Green
    } catch {
        Write-Host "  ERROR: Не удалось клонировать" -ForegroundColor Red
        Write-Host "  Проверяем соединение..." -ForegroundColor Yellow
        try {
            Test-NetConnection -ComputerName github.com -Port 443 -WarningAction SilentlyContinue | Select-Object TcpTestSucceeded
        } catch {}
        exit 1
    }
}

# --- 6. Устанавливаем плагин и конфиг ---
Write-Host "[6/6] Установка плагина..." -ForegroundColor Yellow

# ВАЖНО: OpenCode 2.4.5 игнорирует объектные записи в массиве "plugins"
# opencode.json. Локальные плагины автоматически загружаются из
# ~/.config/opencode/plugins/*.ts. Поэтому opencode.json НЕ трогаем —
# ставим бандл из data-репозитория (он синхронизируется с основной машины).

# 6a. Бандл плагина → ~/.config/opencode/plugins/custom-sync.ts
$pluginsDir = Join-Path $configDir "plugins"
New-Item -ItemType Directory -Force -Path $pluginsDir | Out-Null

$bundleSrc = Join-Path $repoDir "configs\plugins\custom-sync.ts"
if (-not (Test-Path $bundleSrc)) {
    # Фолбэк: локальная сборка в папке рядом со скриптом
    $scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
    $bundleSrc = Join-Path $scriptDir "opencode-custom-sync\dist-plugin\custom-sync.ts"
}
if (-not (Test-Path $bundleSrc)) {
    Write-Host "  ERROR: Бандл custom-sync.ts не найден — ни в data-репозитории, ни в локальной сборке." -ForegroundColor Red
    Write-Host "  Проверь, что репозиторий склонирован, или собери плагин: npm run build" -ForegroundColor Red
    exit 1
}

$bundleDst = Join-Path $pluginsDir "custom-sync.ts"
Copy-Item $bundleSrc $bundleDst -Force
Write-Host "  OK: Плагин установлен → $bundleDst" -ForegroundColor Green

# 6b. sync.json → ~/.config/opencode/sync.json (существующий не трогаем)
$syncSrc = Join-Path $repoDir "configs\sync.json"
$syncDst = Join-Path $configDir "sync.json"
if ((Test-Path $syncSrc) -and -not (Test-Path $syncDst)) {
    Copy-Item $syncSrc $syncDst
    Write-Host "  OK: sync.json установлен → $syncDst" -ForegroundColor Green
} elseif (Test-Path $syncDst) {
    Write-Host "  sync.json уже есть — оставляем без изменений" -ForegroundColor Yellow
} else {
    Write-Host "  WARNING: sync.json не найден в репозитории — синхронизация не запустится." -ForegroundColor Yellow
    Write-Host "  Создай ~/.config/opencode/sync.json вручную (см. README)." -ForegroundColor Yellow
}

# 6c. Ключ шифрования (обязателен: SYNC_ENCRYPTION_KEY)
$key = [Environment]::GetEnvironmentVariable("SYNC_ENCRYPTION_KEY", "User")
if (-not $key) { $key = $env:SYNC_ENCRYPTION_KEY }
if (-not $key) {
    Write-Host "  SYNC_ENCRYPTION_KEY не задан." -ForegroundColor Yellow
    Write-Host "  Введи ТОТ ЖЕ ключ, что стоит на существующей машине" -ForegroundColor Yellow
    Write-Host "  (переменная окружения SYNC_ENCRYPTION_KEY). Иначе старые секреты" -ForegroundColor Yellow
    Write-Host "  не расшифруются." -ForegroundColor Yellow
    $key = Read-Host "SYNC_ENCRYPTION_KEY"
    if (-not $key -or $key -eq "") {
        Write-Host "ERROR: Ключ обязателен!" -ForegroundColor Red
        exit 1
    }
    [Environment]::SetEnvironmentVariable("SYNC_ENCRYPTION_KEY", $key, "User")
    $env:SYNC_ENCRYPTION_KEY = $key
    Write-Host "  OK: Ключ сохранён в переменную окружения" -ForegroundColor Green
} else {
    Write-Host "  OK: SYNC_ENCRYPTION_KEY найден" -ForegroundColor Green
}

# --- Готово ---
Write-Host ""
Write-Host "========================================" -ForegroundColor Cyan
Write-Host "  НАСТРОЙКА ЗАВЕРШЕНА" -ForegroundColor Green
Write-Host "========================================" -ForegroundColor Cyan
Write-Host ""
Write-Host "Что дальше:" -ForegroundColor Yellow
Write-Host "  1. Перезапусти OpenCode" -ForegroundColor White
Write-Host "  2. Плагин сам подтянет конфиги, сессии и workspace с GitHub" -ForegroundColor White
Write-Host ""
Write-Host "Важно про workspace:" -ForegroundColor Yellow
Write-Host "  В sync.json записан путь workspace с исходной машины. Если его нет" -ForegroundColor White
Write-Host "  на этой машине, синхронизация workspace отключится — укажи свой" -ForegroundColor White
Write-Host "  workspaceRoot в $syncDst и перезапусти OpenCode." -ForegroundColor White
Write-Host ""
Write-Host "Если плагин не запустился: посмотри лог %TEMP%\custom-sync-init.log" -ForegroundColor Yellow
Write-Host ""
Write-Host "Data-репозиторий: github.com/SU-5-KsavvaZ/custom-sync" -ForegroundColor Cyan
Write-Host "Устройство готово к синхронизации!" -ForegroundColor Green