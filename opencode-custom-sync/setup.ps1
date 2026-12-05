# ============================================================
# OpenCode Sync Plugin — installation on a new machine
# ============================================================
# Usage: .\setup.ps1 -RepoUrl "https://github.com/USER/repo.git" -EncryptionKey "base64key..."
# ============================================================

param(
    [Parameter(Mandatory=$true)]
    [string]$RepoUrl,

    [Parameter(Mandatory=$true)]
    [string]$EncryptionKey,

    [string]$GithubToken = $env:SYNC_GITHUB_TOKEN,

    [string]$PluginDir = "$env:USERPROFILE\OneDrive\Документы\Проект по умолчанию\opencode-custom-sync",

    [switch]$Force
)

$ErrorActionPreference = "Stop"

function Log($msg) {
    Write-Host "[$(Get-Date -Format 'HH:mm:ss')] $msg" -ForegroundColor Cyan
}

function LogSuccess($msg) {
    Write-Host "[$(Get-Date -Format 'HH:mm:ss')] $msg" -ForegroundColor Green
}

function LogError($msg) {
    Write-Host "[$(Get-Date -Format 'HH:mm:ss')] ERROR: $msg" -ForegroundColor Red
}

# Check prerequisites
Log "Checking prerequisites..."

if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
    LogError "Git not found. Install Git first: https://git-scm.com/download/win"
    exit 1
}

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    LogError "Node.js not found. Install Node.js first: https://nodejs.org/"
    exit 1
}

if (-not (Get-Command npm -ErrorAction SilentlyContinue)) {
    LogError "npm not found. Check Node.js installation."
    exit 1
}

Log "Git: $(git --version)"
Log "Node: $(node --version)"
Log "npm: $(npm --version)"

# Clone or update repo
if (Test-Path "$PluginDir\.git") {
    Log "Plugin repo already exists at $PluginDir"
    if ($Force) {
        Log "Force mode — removing old version..."
        Remove-Item $PluginDir -Recurse -Force
    } else {
        Log "Pulling latest changes..."
        Set-Location $PluginDir
        git pull origin main
        Set-Location $PSScriptRoot
        LogSuccess "Updated to latest"
    }
} else {
    Log "Cloning plugin repo..."
    if (Test-Path $PluginDir) {
        Remove-Item $PluginDir -Recurse -Force
    }
    git clone $RepoUrl $PluginDir
    LogSuccess "Cloned to $PluginDir"
}

# Install dependencies
Log "Installing dependencies..."
Set-Location $PluginDir
npm install

# Build
Log "Building plugin..."
npm run build

# Check if build succeeded
if ($LASTEXITCODE -ne 0) {
    LogError "Build failed"
    exit 1
}
LogSuccess "Build successful"

# Set environment variables if not already set
if (-not $GithubToken) {
    Log "SYNC_GITHUB_TOKEN not set in env"
    $token = Read-Host "Enter your GitHub token (ghp_...)"
    $GithubToken = $token
}

if (-not $EncryptionKey) {
    Log "SYNC_ENCRYPTION_KEY not set in env"
    $EncryptionKey = Read-Host "Enter encryption key (or press Enter to generate)"
    if (-not $EncryptionKey) {
        $EncryptionKey = [Convert]::ToBase64String([System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes(32))
        try { $EncryptionKey | Set-Clipboard } catch {}
        Log "Generated key copied to clipboard (not displayed)"
    }
}

# Save env vars to current user profile
Log "Saving environment variables to user profile..."
[Environment]::SetEnvironmentVariable("SYNC_GITHUB_TOKEN", $GithubToken, "User")
[Environment]::SetEnvironmentVariable("SYNC_ENCRYPTION_KEY", $EncryptionKey, "User")

# Verify
$testToken = [Environment]::GetEnvironmentVariable("SYNC_GITHUB_TOKEN", "User")
$testKey = [Environment]::GetEnvironmentVariable("SYNC_ENCRYPTION_KEY", "User")

if ($testToken -ne $GithubToken -or $testKey -ne $EncryptionKey) {
    LogError "Failed to save env vars. Set them manually:"
    Log "  Windows: System Properties > Environment Variables"
    Log "  Linux/macOS: ~/.bashrc or ~/.zshrc"
    exit 1
}

LogSuccess "Environment variables saved"

# Show next steps
function Write-ConfigSnippet {
    $q = '"'
    $lines = @(
        '{',
        '  "plugins": [',
        '    {',
        "      ${q}package${q}: ${q}${PluginDir}${q},",
        '      "config": {',
        '        "repo": {',
        "          ${q}url${q}: ${q}${RepoUrl}${q},",
        '          "branch": "main"',
        '        },',
        '        "auth": {',
        '          "method": "token"',
        '        },',
        '        "encryption": {',
        '          "method": "aes-256-gcm"',
        '        },',
        '        "polling": {',
        '          "enabled": true,',
        '          "scanInterval": "2m"',
        '        },',
        '        "autoPull": true,',
        '        "autoPush": true',
        '      }',
        '    }',
        '  ]',
        '}'
    )
    foreach ($line in $lines) {
        Write-Host $line
    }
}

Write-Host ""
Log "Setup complete!"
Write-Host ""
Write-Host "Next steps:"
Write-Host "  1. Open opencode.jsonc (usually in %APPDATA%\opencode\ or ~/.config/opencode/)"
Write-Host "  2. Add the plugin to the plugins array:"
Write-Host ""
Write-ConfigSnippet
Write-Host ""
Write-Host "  3. Restart OpenCode"
Write-Host ""
LogSuccess "Plugin ready at $PluginDir"
