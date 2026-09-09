#!/bin/bash
set -e

# OB Agents CLI Installation Script
#
# The package is not published to the npm registry, so install from a
# source clone instead. Run this script from the repository root:
#
#   git clone https://github.com/abdullah-mhassan/obagents.git
#   cd obagents
#   ./install.sh

echo "Installing OB Agents CLI from source..."

if ! command -v npm &> /dev/null
then
    echo "npm could not be found. Please install Node.js and npm first."
    echo "Visit: https://nodejs.org/"
    exit 1
fi

if ! command -v pnpm &> /dev/null
then
    echo "pnpm could not be found. Installing via corepack..."
    corepack enable
    corepack prepare pnpm@latest --activate
fi

echo "Installing dependencies..."
pnpm install

echo "Building..."
pnpm run build

echo "Linking globally via npm..."
npm link

echo ""
echo "========================================="
echo "✅ OB Agents CLI installed successfully! "
echo "Run 'ob --help' to get started."
echo "========================================="
