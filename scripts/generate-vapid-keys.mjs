#!/usr/bin/env node
import { generateKeyPairSync } from 'node:crypto';
import { fileURLToPath } from 'node:url';

function base64UrlToBuffer(b64url) {
  const padded = String(b64url).replace(/-/g, '+').replace(/_/g, '/') +
    '='.repeat((4 - (String(b64url).length % 4)) % 4);
  return Buffer.from(padded, 'base64');
}

function bufferToBase64Url(buf) {
  return Buffer.from(buf)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

/**
 * Generates an RFC 8292 P-256 VAPID keypair using built-in node:crypto.
 * - publicKey: 65-byte uncompressed point (0x04 || x || y) in base64url
 * - privateKey: 32-byte private scalar d in base64url
 */
export function generateVapidKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ec', {
    namedCurve: 'P-256'
  });

  const privJwk = privateKey.export({ format: 'jwk' });
  const pubJwk = publicKey.export({ format: 'jwk' });

  const x = base64UrlToBuffer(pubJwk.x);
  const y = base64UrlToBuffer(pubJwk.y);
  const d = base64UrlToBuffer(privJwk.d);

  if (x.length !== 32 || y.length !== 32 || d.length !== 32) {
    throw new Error('Unexpected P-256 JWK coordinate byte length');
  }

  const uncompressedPublicKey = Buffer.concat([Buffer.from([0x04]), x, y]);

  return {
    publicKey: bufferToBase64Url(uncompressedPublicKey),
    privateKey: bufferToBase64Url(d),
    subject: 'mailto:support@saveraparadise.foodbliz.in'
  };
}

const isDirectCli =
  process.argv[1] &&
  fileURLToPath(import.meta.url).toLowerCase() === String(process.argv[1]).toLowerCase();

if (isDirectCli) {
  const pair = generateVapidKeyPair();
  console.log('\n=== Savera Paradise VAPID Keypair (RFC 8292 P-256) ===\n');
  console.log('# Add to Cloudflare Pages Secrets / Vercel Env / .env:');
  console.log(`VAPID_PUBLIC_KEY=${pair.publicKey}`);
  console.log(`VAPID_PRIVATE_KEY=${pair.privateKey}`);
  console.log(`VAPID_SUBJECT=${pair.subject}\n`);
}
