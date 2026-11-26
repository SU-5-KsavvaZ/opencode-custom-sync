#!/usr/bin/env bash
# ============================================================
# OpenCode Sync Plugin — installation on a new machine (Linux/macOS)
# ============================================================
# Usage: ./install.sh --repo-url "https://github.com/USER/repo.git" --encryption-key "base64key..."
# ============================================================

set -euo pipefail

RED='\033[0;31m'
GREEN='\033[0;32m'
CYAN='\033[0;36m'
NC='\033[0m'

info()  { echo -e "${CYAN}[$(date '+%H:%M:%S')] $*${NC}"; }
success() { echo -e "${GREEN}[$(date '+%H:%M:%S')] $*${NC}"; }
error()  { echo -e "${RED}[$(date '+%H:%M:%S')] ERROR: $*${NC}" >&2; }

# Parse arguments
REPO_URL=""
ENCRYPTION_KEY=""
PLUGIN_DIR="$HOME/opencode-custom-sync"

while [[ $# -gt 0 ]]; do
    case "$1" in
        --repo-url)    REPO_URL="$2";     shift 2 ;;
        --encryption-key) ENCRYPTION_KEY="$2"; shift 2 ;;
        --dir)         PLUGIN_DIR="$2";   shift 2 ;;
        --force)       FORCE=1;           shift   ;;
        *)             error "Unknown option: $1"; exit 1 ;;
    esac
done

if [[ -z "$REPO_URL" ]]; then
    error "Repo URL is required: --repo-url https://github.com/USER/repo.git"
    exit 1
fi

if [[ -z "$ENCRYPTION_KEY" ]]; then
    ENCRYPTION_KEY="$SYNC_ENCRYPTION_KEY"
fi

# Check prerequisites
info "Checking prerequisites..."

if ! command -v git &>/dev/null; then
    error "Git not found. Install Git first: https://git-scm.com"
    exit 1
fi

if ! command -v node &>/dev/null; then
    error "Node.js not found. Install Node.js first: https://nodejs.org/"
    exit 1
fi

if ! command -v npm &>/dev/null; then
    error "npm not found. Check Node.js installation."
    exit 1
fi

info "Git: $(git --version)"
info "Node: $(node --version)"
info "npm: $(npm --version)"

# Clone or update repo
if [[ -d "$PLUGIN_DIR/.git" ]]; then
    info "Plugin repo already exists at $PLUGIN_DIR"
    if [[ "${FORCE:-0}" == "1" ]]; then
        info "Force mode — removing old version..."
        rm -rf "$PLUGIN_DIR"
    else
        info "Pulling latest changes..."
        cd "$PLUGIN_DIR"
        git pull origin main
        cd - > /dev/null
        success "Updated to latest"
    fi
else
    info "Cloning plugin repo..."
    [[ -d "$PLUGIN_DIR" ]] && rm -rf "$PLUGIN_DIR"
    git clone "$REPO_URL" "$PLUGIN_DIR"
    success "Cloned to $PLUGIN_DIR"
fi

# Install dependencies
info "Installing dependencies..."
cd "$PLUGIN_DIR"
npm install

# Build
info "Building plugin..."
npm run build

if [[ ${PIPESTATUS[1]} -ne 0 ]]; then
    error "Build failed"
    exit 1
fi
success "Build successful"

# Handle encryption key
if [[ -z "$ENCRYPTION_KEY" ]]; then
    info "SYNC_ENCRYPTION_KEY not set in env"
    read -rs -p "Enter encryption key (or press Enter to generate): " ENCRYPTION_KEY
    if [[ -z "$ENCRYPTION_KEY" ]]; then
        ENCRYPTION_KEY=$(node -e "console.log(require('crypto').randomBytes(32).toString('base64'))")
        info "Generated key saved (not displayed for security)"
    fi
fi

# Handle GitHub token
GITHUB_TOKEN="${SYNC_GITHUB_TOKEN:-}"
if [[ -z "$GITHUB_TOKEN" ]]; then
    info "SYNC_GITHUB_TOKEN not set in env"
    read -rs -p "Enter your GitHub token (ghp_...): " GITHUB_TOKEN
    echo
fi

# Save env vars to shell profile
info "Saving environment variables to shell profile..."

PROFILE_FILE=""
if [[ "$OSTYPE" == "darwin"* ]]; then
    # macOS
    if [[ -f "$HOME/.zshrc" ]]; then
        PROFILE_FILE="$HOME/.zshrc"
    elif [[ -f "$HOME/.bashrc" ]]; then
        PROFILE_FILE="$HOME/.bashrc"
    elif [[ -f "$HOME/.bash_profile" ]]; then
        PROFILE_FILE="$HOME/.bash_profile"
    fi
elif [[ "$OSTYPE" == "linux-gnu"* ]]; then
    # Linux
    if [[ -f "$HOME/.bashrc" ]]; then
        PROFILE_FILE="$HOME/.bashrc"
    elif [[ -f "$HOME/.zshrc" ]]; then
        PROFILE_FILE="$HOME/.zshrc"
    elif [[ -f "$HOME/.profile" ]]; then
        PROFILE_FILE="$HOME/.profile"
    fi
fi

if [[ -n "$PROFILE_FILE" ]]; then
    # Remove old entries if any
    sed -i '' '/# OpenCode Sync Plugin/d' "$PROFILE_FILE" 2>/dev/null || true
    sed -i '/# OpenCode Sync Plugin/d' "$PROFILE_FILE" 2>/dev/null || true

    # Append new entries
    cat >> "$PROFILE_FILE" << EOF

# OpenCode Sync Plugin
export SYNC_GITHUB_TOKEN='$GITHUB_TOKEN'
export SYNC_ENCRYPTION_KEY='$ENCRYPTION_KEY'
EOF
    success "Environment variables saved to $PROFILE_FILE"
    info "Run: source $PROFILE_FILE"
else
    error "Could not find a shell profile file. Set env vars manually:"
    error "  export SYNC_GITHUB_TOKEN='$GITHUB_TOKEN'"
    error "  export SYNC_ENCRYPTION_KEY='$ENCRYPTION_KEY'"
    exit 1
fi

# Show next steps
CONFIG_SNIPPET=$(cat << EOF
{
  "plugins": [{
    "package": "$PLUGIN_DIR",
    "config": {
      "repo": {
        "url": "$REPO_URL",
        "branch": "main"
      },
      "auth": {
        "method": "token"
      },
      "encryption": {
        "method": "aes-256-gcm"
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
EOF
)

echo ""
success "Setup complete!"
echo ""
info "Next steps:"
echo "  1. Open opencode.jsonc (usually ~/.config/opencode/ or ~/Library/Application Support/opencode/)"
echo "  2. Add the plugin to the plugins array:"
echo ""
echo "$CONFIG_SNIPPET"
echo ""
echo "  3. source $PROFILE_FILE  (or restart terminal)"
echo "  4. Restart OpenCode"
echo ""
success "Plugin ready at $PLUGIN_DIR"
