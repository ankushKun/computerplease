#!/bin/sh
# Generate a P-256 MITM CA for a self-hosted deploy.
# Writes the public cert into src/mitm-ca-cert.ts and the private key into
# the gitignored src/certs/ directory. Re-deploy after this so the guest
# and the Worker secret stay in sync.
set -e
umask 077
root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
certs="$root/src/certs"
mkdir -p "$certs"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 \
  -days 3650 -nodes \
  -keyout "$tmp/ca-key.pem" \
  -out "$certs/ca.crt" \
  -subj "/CN=computerplease MITM CA"

openssl pkcs8 -topk8 -nocrypt -in "$tmp/ca-key.pem" -out "$certs/ca.pkcs8.pem"
cp "$certs/ca.pkcs8.pem" "$certs/ca.key"
chmod 600 "$certs/ca.pkcs8.pem" "$certs/ca.key"

python3 - "$certs/ca.crt" "$root/src/mitm-ca-cert.ts" << 'PY'
import pathlib, sys
pem = pathlib.Path(sys.argv[1]).read_text()
if "BEGIN CERTIFICATE" not in pem:
    raise SystemExit("expected a PEM certificate")
escaped = pem.replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n")
pathlib.Path(sys.argv[2]).write_text(f'export const CA_CERT_PEM = "{escaped}";\n')
PY

echo "Wrote $certs/ca.crt (public) and $certs/ca.pkcs8.pem (private, gitignored)."
echo "Updated src/mitm-ca-cert.ts with the new public cert."
echo "Now install the private key as a Worker secret:"
echo "  npx wrangler secret put MITM_CA_KEY < src/certs/ca.pkcs8.pem"
