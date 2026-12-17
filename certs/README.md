# Rithmic TLS trust file (local only)

The Rithmic TLS trust file `rithmic_ssl_cert_auth_params` is **not included** in this repository because it is supplied with the proprietary Rithmic SDK package. It is gitignored here.

To connect to a `wss://` Rithmic endpoint:

1. Copy `rithmic_ssl_cert_auth_params` from your Rithmic RProtocolAPI package into this directory, or point `RITHMIC_CA_FILE` at your local copy.
2. Keep it untracked — `.gitignore` ignores everything here except this README.

TLS certificate verification is always enabled. Do not commit or redistribute the Rithmic-supplied files.
