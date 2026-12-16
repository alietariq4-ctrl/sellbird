#!/usr/bin/env bash
set -euo pipefail

DOMAIN="${DOMAIN:-leadgen.inspiretechnology.org}"
DOMAIN_DIR="${DOMAIN_DIR:-$HOME/domains/$DOMAIN}"
PUBLIC_HTML="$DOMAIN_DIR/public_html"
PASSENGER_DIR="$DOMAIN_DIR/passenger"
DATA_HOME="${SELLBIRD_HOME:-$HOME/leadgen-home}"
VENV_DIR="${VENV_DIR:-$HOME/leadgen-venv}"
NODE_BIN="${NODE_BIN:-/opt/alt/alt-nodejs20/root/bin/node}"

mkdir -p "$DATA_HOME/data" "$PASSENGER_DIR/tmp"
cp "$PUBLIC_HTML/scripts/hostinger_passenger.js" "$PASSENGER_DIR/server.js"

cat > "$PUBLIC_HTML/.htaccess" <<EOF
PassengerAppRoot $PASSENGER_DIR
PassengerAppType node
PassengerNodejs $NODE_BIN
PassengerStartupFile server.js
PassengerBaseURI /
PassengerRestartDir $PASSENGER_DIR/tmp
SetEnv SELLBIRD_HOME $DATA_HOME
SetEnv LEADGEN_APP_DIR $PUBLIC_HTML
SetEnv LEADGEN_PYTHON_BIN $VENV_DIR/bin/python
SetEnv LSNODE_CONSOLE_LOG console.log
Header always set Alt-Svc "clear"
EOF

touch "$PASSENGER_DIR/tmp/restart.txt"
echo "Configured Passenger bridge in $PASSENGER_DIR and $PUBLIC_HTML/.htaccess"
