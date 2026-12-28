#!/usr/bin/env bash
set -euo pipefail

# Enforce zero assumes / axioms in committed Dafny proofs (stripping // comments)
if sed 's|//.*||' proofs/src/harness_kernel.dfy proofs/harness_laws.dfy | grep -En '\b(assume|axiom)\b'; then
  echo "ERROR: Forbidden assume/axiom found in Dafny proofs" >&2
  exit 1
fi

# Verify full harness domain laws (46 VCs across harness_kernel.dfy + harness_laws.dfy)
dafny verify --verify-included-files proofs/harness_laws.dfy
