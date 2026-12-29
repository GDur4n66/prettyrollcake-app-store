# Public Relay: fixed address inside the Umbrel network, used by torrc.template
export APP_PUBLIC_RELAY_IP="10.21.114.22"

# The onion address of the relay (not of the admin page). It appears after the
# tor container has run once.
public_relay_hidden_service_file="${EXPORTS_TOR_DATA_DIR}/app-${EXPORTS_APP_ID}-relay/hostname"
export APP_PUBLIC_RELAY_HIDDEN_SERVICE="$(cat "${public_relay_hidden_service_file}" 2>/dev/null || echo "notyetset.onion")"
unset public_relay_hidden_service_file
