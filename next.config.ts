import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  serverExternalPackages: [
    "@bitgo/utxo-lib",
    "@bitgo/secp256k1",
    "@bitgo/blake2b",
    "bech32",
  ],
};

export default nextConfig;
