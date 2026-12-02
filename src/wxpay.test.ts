import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import {
  createCipheriv,
  createPrivateKey,
  generateKeyPairSync,
  type KeyObject,
  sign,
  X509Certificate,
} from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WxpayRequestError, WxpaySDK } from './wxpay.ts';

const MERCHANT = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PLATFORM = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PLATFORM_ID = 'PUB_KEY_ID_100';
const API_V3_KEY = '0123456789abcdefghijklmnopqrstuv';
const baseConfig = {
  mchid: 'merchant-fixture',
  rsaSN: 'merchant-cert-fixture',
  keyString: MERCHANT.privateKey.export({ format: 'der', type: 'pkcs8' })
    .toString('base64').match(/.{1,64}/g)?.join('\n') ?? '',
  verifyResponses: true,
};
const platformPublicKey = {
  id: PLATFORM_ID,
  pem: PLATFORM.publicKey.export({ format: 'pem', type: 'spki' }).toString(),
};

function signedJSON(
  value: unknown,
  options: {
    serial?: string;
    key?: KeyObject;
    offset?: number;
    status?: number;
  } = {},
): Response {
  const body = JSON.stringify(value, null, 2);
  const timestamp = Math.floor(Date.now() / 1000) + (options.offset ?? 0);
  const nonce = crypto.randomUUID();
  return new Response(body, {
    status: options.status,
    headers: {
      'Content-Type': 'application/json',
      'Wechatpay-Timestamp': String(timestamp),
      'Wechatpay-Nonce': nonce,
      'Wechatpay-Serial': options.serial ?? PLATFORM_ID,
      'Wechatpay-Signature': sign(
        'RSA-SHA256',
        Buffer.from(`${timestamp}\n${nonce}\n${body}\n`),
        options.key ?? PLATFORM.privateKey,
      ).toString('base64'),
    },
  });
}

test('verified V3 payment query, refund submission and refund lookup', async () => {
  const requests: Array<{ url: URL; init?: RequestInit }> = [];
  const controller = new AbortController();
  const sdk = new WxpaySDK({
    ...baseConfig,
    platformPublicKey,
    fetcher: (input, init) => {
      const url = new URL(String(input));
      requests.push({ url, init });
      assert.equal(init?.redirect, 'error');
      assert.strictEqual(init?.signal, controller.signal);
      const headers = new Headers(init?.headers);
      assert.match(
        headers.get('Authorization') ?? '',
        /^WECHATPAY2-SHA256-RSA2048 /,
      );
      assert.equal(headers.get('Wechatpay-Serial'), PLATFORM_ID);
      if (url.pathname.includes('/transactions/')) {
        return Promise.resolve(signedJSON({ trade_state: 'SUCCESS' }));
      }
      return Promise.resolve(signedJSON({ status: 'PROCESSING' }));
    },
  });
  assert.deepEqual(await sdk.queryByID('trade/42', controller.signal), {
    trade_state: 'SUCCESS',
  });
  const refund = {
    transaction_id: 'trade/42',
    out_refund_no: 'refund/42',
    amount: { total: 100, refund: 100, currency: 'CNY' },
  };
  assert.equal(
    (await sdk.refunds(refund, controller.signal)).status,
    'PROCESSING',
  );
  assert.equal(
    (await sdk.queryRefund('refund/42', controller.signal)).status,
    'PROCESSING',
  );
  assert.equal(requests[0].url.pathname, '/v3/pay/transactions/id/trade%2F42');
  assert.equal(requests[0].url.searchParams.get('mchid'), baseConfig.mchid);
  assert.deepEqual(JSON.parse(String(requests[1].init?.body)), refund);
  assert.equal(
    requests[2].url.pathname,
    '/v3/refund/domestic/refunds/refund%2F42',
  );
});

test('only an authenticated success is returned and known HTTP errors stay typed', async (t) => {
  for (
    const [name, reply, error] of [
      ['missing signature', Response.json({ status: 'SUCCESS' }), {
        kind: 'response',
        status: 200,
      }],
      [
        'unknown key',
        signedJSON({ status: 'SUCCESS' }, { serial: 'PUB_KEY_ID_99' }),
        { kind: 'response', status: 200 },
      ],
      ['stale signature', signedJSON({ status: 'SUCCESS' }, { offset: -360 }), {
        kind: 'response',
        status: 200,
      }],
      [
        'invalid signature',
        signedJSON({ status: 'SUCCESS' }, { key: MERCHANT.privateKey }),
        { kind: 'response', status: 200 },
      ],
      [
        'invalid signed not found',
        signedJSON({ code: 'RESOURCE_NOT_EXISTS' }, {
          status: 404,
          key: MERCHANT.privateKey,
        }),
        { kind: 'response', status: 404 },
      ],
      [
        'ordinary 404 from HTTPS endpoint',
        Response.json({
          code: 'RESOURCE_NOT_EXISTS',
          message: 'sensitive fixture',
        }, { status: 404 }),
        { kind: 'http', status: 404, code: 'RESOURCE_NOT_EXISTS' },
      ],
      [
        'non-JSON 404',
        new Response('{"code":"RESOURCE_NOT_EXISTS"}', { status: 404 }),
        { kind: 'http', status: 404 },
      ],
    ] as const
  ) {
    await t.test(name, async () => {
      const sdk = new WxpaySDK({
        ...baseConfig,
        platformPublicKey,
        fetcher: () => Promise.resolve(reply),
      });
      await assert.rejects(
        () => sdk.queryRefund('refund'),
        (actual: unknown) => {
          assert.ok(actual instanceof WxpayRequestError);
          assert.equal(actual.kind, error.kind);
          assert.equal(actual.status, error.status);
          assert.equal(actual.code, 'code' in error ? error.code : undefined);
          assert.doesNotMatch(String(actual), /sensitive fixture/);
          return true;
        },
      );
    });
  }
});

test('abort signal cancels the transport', async () => {
  const controller = new AbortController();
  const sdk = new WxpaySDK({
    ...baseConfig,
    platformPublicKey,
    fetcher: (_, init) => {
      assert.strictEqual(init?.signal, controller.signal);
      return new Promise((_resolve, reject) => {
        controller.signal.addEventListener(
          'abort',
          () => reject(controller.signal.reason),
          { once: true },
        );
        controller.abort();
      });
    },
  });
  await assert.rejects(() => sdk.queryRefund('refund', controller.signal), {
    kind: 'transport',
  });
});

function createCertificate(directory: string, name: string, serial: string) {
  const keyFile = join(directory, `${name}.key`);
  const certificateFile = join(directory, `${name}.crt`);
  execFileSync('openssl', [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-days',
    '1',
    '-subj',
    `/CN=${name}`,
    '-set_serial',
    serial,
    '-keyout',
    keyFile,
    '-out',
    certificateFile,
  ], { stdio: 'ignore' });
  const pem = readFileSync(certificateFile);
  return {
    key: createPrivateKey(readFileSync(keyFile)),
    serial: new X509Certificate(pem).serialNumber,
    pem,
  };
}

test('platform certificates are decrypted, authenticated, cached and refreshed on rotation', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'wechat-sdk-test-'));
  try {
    const first = createCertificate(directory, 'platform-first', '0x12345678');
    const second = createCertificate(
      directory,
      'platform-second',
      '0x23456789',
    );
    let downloads = 0;
    let current = first;
    let certificateSigner = first;
    const certificateResponse = (): Response => {
      const nonce = 'certificate1';
      const associatedData = 'certificate';
      const cipher = createCipheriv(
        'aes-256-gcm',
        Buffer.from(API_V3_KEY),
        Buffer.from(nonce),
      );
      cipher.setAAD(Buffer.from(associatedData));
      const ciphertext = Buffer.concat([
        cipher.update(current.pem),
        cipher.final(),
        cipher.getAuthTag(),
      ]);
      return signedJSON({
        data: [{
          serial_no: current.serial,
          encrypt_certificate: {
            algorithm: 'AEAD_AES_256_GCM',
            nonce,
            associated_data: associatedData,
            ciphertext: ciphertext.toString('base64'),
          },
        }],
      }, { key: certificateSigner.key, serial: certificateSigner.serial });
    };
    const fetcher: typeof fetch = (input) => {
      if (new URL(String(input)).pathname === '/v3/certificates') {
        downloads++;
        return Promise.resolve(certificateResponse());
      }
      return Promise.resolve(signedJSON({ status: 'SUCCESS' }, {
        key: current.key,
        serial: current.serial,
      }));
    };
    const sdk = new WxpaySDK({
      ...baseConfig,
      apiV3KeyString: API_V3_KEY,
      fetcher,
    });
    assert.equal((await sdk.queryRefund('fixture')).status, 'SUCCESS');
    assert.equal((await sdk.queryRefund('fixture')).status, 'SUCCESS');
    assert.equal(downloads, 1);

    current = second;
    assert.equal((await sdk.queryRefund('fixture')).status, 'SUCCESS');
    assert.equal(downloads, 2);

    certificateSigner = second;
    const badKey = new WxpaySDK({
      ...baseConfig,
      apiV3KeyString: 'x'.repeat(32),
      fetcher,
    });
    await assert.rejects(() => badKey.queryRefund('fixture'), {
      kind: 'response',
    });
    certificateSigner = first;
    const unknownSigner = new WxpaySDK({
      ...baseConfig,
      apiV3KeyString: API_V3_KEY,
      fetcher,
    });
    await assert.rejects(() => unknownSigner.queryRefund('fixture'), {
      kind: 'response',
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
