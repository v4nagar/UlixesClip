#!/usr/bin/env node
/**
 * Fails if a credential-shaped string is in any file git would commit (tracked + untracked-not-ignored).
 * Part of `pnpm check` (spec §16 M8: secrets). Values are masked in the output.
 * Test doubles are allowed when the matched token itself says so ("fake", "example", "dummy").
 */
import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";

const PATTERNS = [
  ["Stripe secret/restricted key", /\b[sr]k_(?:live|test)_[0-9A-Za-z]{16,}\b/g],
  ["Stripe webhook secret", /\bwhsec_[0-9A-Za-z]{20,}\b/g],
  ["Google OAuth client secret", /\bGOCSPX-[0-9A-Za-z_-]{20,}/g],
  ["Google access token", /\bya29\.[0-9A-Za-z_-]{20,}/g],
  ["Google refresh token", /\b1\/\/0[0-9A-Za-z_-]{30,}/g],
  ["Google API key", /\bAIza[0-9A-Za-z_-]{35}\b/g],
  ["NVIDIA API key", /\bnvapi-[0-9A-Za-z_-]{20,}/g],
  ["Anthropic API key", /\bsk-ant-[0-9A-Za-z_-]{20,}/g],
  ["AWS access key id", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g],
  ["GitHub token", /\bgh[pousr]_[0-9A-Za-z]{36,}\b/g],
  ["RunPod S3 API key secret", /\brps_[0-9A-Za-z]{20,}/g],
  ["RunPod API key", /\brpa_[0-9A-Za-z]{20,}/g],
  ["UlixesClip API key", /\bulx_[a-z0-9]{12}_[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g],
  ["Private key", /-----BEGIN (?:RSA |EC |OPENSSH |DSA |)PRIVATE KEY-----/g],
];
const ENV_SECRET = /^\s*(AUTH_SECRET|TOKEN_ENCRYPTION_KEY|STRIPE_SECRET_KEY|STRIPE_WEBHOOK_SECRET|GOOGLE_CLIENT_SECRET|NVIDIA_API_KEY|ANTHROPIC_API_KEY|METRICS_TOKEN|DEV_PG_PASSWORD|S3_SECRET_ACCESS_KEY)\s*=\s*(\S+)/;
const ALLOWED_TOKEN = /fake|example|dummy|placeholder|change-me|dev[-_]only/i;

const files = execFileSync("git", ["ls-files", "-co", "--exclude-standard", "-z"], { encoding: "utf8" }).split("\0").filter(Boolean);
const hits = [];
for (const f of files) {
  let st;
  try {
    st = statSync(f);
  } catch {
    continue; // deleted in the working tree
  }
  if (!st.isFile() || st.size > 5 * 1024 * 1024) continue;
  const buf = readFileSync(f);
  if (buf.subarray(0, 8000).includes(0)) continue; // binary
  const lines = buf.toString("utf8").split(/\r?\n/);
  lines.forEach((line, i) => {
    for (const [name, re] of PATTERNS) {
      for (const m of line.matchAll(re)) if (!ALLOWED_TOKEN.test(m[0])) hits.push(`${f}:${i + 1}  ${name}  ${m[0].slice(0, 8)}…`);
    }
    // Real values assigned in env-style files (the example file must keep them empty).
    if (/(^|\/)\.env(\.|$)|\.env$/.test(f)) {
      const m = ENV_SECRET.exec(line);
      if (m && !ALLOWED_TOKEN.test(m[2]) && !m[2].startsWith("#")) hits.push(`${f}:${i + 1}  ${m[1]} has a value  ${m[2].slice(0, 4)}…`);
    }
  });
}
if (hits.length) {
  console.error(`secrets-scan: ${hits.length} possible secret(s) in files git would commit:\n  ${hits.join("\n  ")}`);
  console.error("Remove them (and rotate any real one). Test doubles must contain 'fake' in the value.");
  process.exit(1);
}
console.log(`secrets-scan: ${files.length} files checked, no credentials found`);
