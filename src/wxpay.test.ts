import { AsnParser, AsnSerializer } from '@peculiar/asn1-schema';
import {
  AlgorithmIdentifier,
  Certificate,
  Name,
  SubjectPublicKeyInfo,
  TBSCertificate,
  Validity,
  Version,
} from '@peculiar/asn1-x509';
import { decodeHex, encodeBase64 } from '@std/encoding';
import assert from 'node:assert/strict';
import test from 'node:test';
import { WxpayRequestError, WxpaySDK } from './wxpay.ts';

const RSA = 'RSASSA-PKCS1-v1_5';
const encoder = new TextEncoder();

function generateRsaKeys() {
  return crypto.subtle.generateKey(
    {
      name: RSA,
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    true,
    ['sign', 'verify'],
  );
}

function pem(label: string, value: ArrayBuffer): string {
  const wrapped = encodeBase64(value).match(/.{1,64}/g)?.join('\n');
  return `-----BEGIN ${label}-----\n${wrapped}\n-----END ${label}-----`;
}

const [MERCHANT, PLATFORM] = await Promise.all([
  generateRsaKeys(),
  generateRsaKeys(),
]);
const PLATFORM_ID = 'PUB_KEY_ID_100';
const API_V3_KEY = '0123456789abcdefghijklmnopqrstuv';
const baseConfig = {
  mchid: 'merchant-fixture',
  rsaSN: 'merchant-cert-fixture',
  keyString:
    encodeBase64(await crypto.subtle.exportKey('pkcs8', MERCHANT.privateKey))
      .match(/.{1,64}/g)?.join('\n') ?? '',
  verifyResponses: true,
};
const platformPublicKey = {
  id: PLATFORM_ID,
  pem: pem(
    'PUBLIC KEY',
    await crypto.subtle.exportKey('spki', PLATFORM.publicKey),
  ),
};

async function signedJSON(
  value: unknown,
  options: {
    serial?: string;
    key?: CryptoKey;
    offset?: number;
    status?: number;
  } = {},
): Promise<Response> {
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
      'Wechatpay-Signature': encodeBase64(
        await crypto.subtle.sign(
          RSA,
          options.key ?? PLATFORM.privateKey,
          encoder.encode(`${timestamp}\n${nonce}\n${body}\n`),
        ),
      ),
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

async function createCertificate(serial: string, derSerial = serial) {
  const keys = await generateRsaKeys();
  const signatureAlgorithm = new AlgorithmIdentifier({
    algorithm: '1.2.840.113549.1.1.11',
    parameters: decodeHex('0500').buffer,
  });
  // DER 编码的测试名称 CN=A, 使证书可被标准 X.509 解析器读取。
  const name = AsnParser.parse(decodeHex('300C310A30080603550403130141'), Name);
  const now = Date.now();
  const tbsCertificate = new TBSCertificate({
    version: Version.v3,
    serialNumber: decodeHex(derSerial).buffer,
    signature: signatureAlgorithm,
    subject: name,
    issuer: name,
    validity: new Validity({
      notBefore: new Date(now - 60_000),
      notAfter: new Date(now + 60 * 60_000),
    }),
    subjectPublicKeyInfo: AsnParser.parse(
      await crypto.subtle.exportKey('spki', keys.publicKey),
      SubjectPublicKeyInfo,
    ),
  });
  const signatureValue = await crypto.subtle.sign(
    RSA,
    keys.privateKey,
    AsnSerializer.serialize(tbsCertificate),
  );
  const certificate = new Certificate({
    tbsCertificate,
    signatureAlgorithm,
    signatureValue,
  });
  return {
    key: keys.privateKey,
    serial,
    pem: pem('CERTIFICATE', AsnSerializer.serialize(certificate)),
  };
}

test('platform certificates are decrypted, authenticated, cached and refreshed on rotation', async () => {
  const [first, second] = await Promise.all([
    createCertificate('12345678'),
    createCertificate('A3456789', '00A3456789'),
  ]);
  const encryptionKey = await crypto.subtle.importKey(
    'raw',
    encoder.encode(API_V3_KEY),
    'AES-GCM',
    false,
    ['encrypt'],
  );
  let downloads = 0;
  let current = first;
  let certificateSigner = first;
  let certificateOverrides: { serial_no?: string; expire_time?: string } = {};
  const certificateResponse = async (): Promise<Response> => {
    const nonce = crypto.randomUUID().slice(0, 12);
    const associatedData = 'certificate';
    const ciphertext = await crypto.subtle.encrypt(
      {
        name: 'AES-GCM',
        iv: encoder.encode(nonce),
        additionalData: encoder.encode(associatedData),
      },
      encryptionKey,
      encoder.encode(current.pem),
    );
    return await signedJSON({
      data: [{
        serial_no: current.serial,
        ...certificateOverrides,
        encrypt_certificate: {
          algorithm: 'AEAD_AES_256_GCM',
          nonce,
          associated_data: associatedData,
          ciphertext: encodeBase64(ciphertext),
        },
      }],
    }, { key: certificateSigner.key, serial: certificateSigner.serial });
  };
  const fetcher: typeof fetch = (input) => {
    if (new URL(String(input)).pathname === '/v3/certificates') {
      downloads++;
      return certificateResponse();
    }
    return signedJSON({ status: 'SUCCESS' }, {
      key: current.key,
      serial: current.serial,
    });
  };
  const config = { ...baseConfig, apiV3KeyString: API_V3_KEY, fetcher };
  const sdk = new WxpaySDK(config);
  assert.equal((await sdk.queryRefund('fixture')).status, 'SUCCESS');
  assert.equal((await sdk.queryRefund('fixture')).status, 'SUCCESS');
  assert.equal(downloads, 1);

  current = second;
  assert.equal((await sdk.queryRefund('fixture')).status, 'SUCCESS');
  assert.equal(downloads, 2);

  certificateSigner = second;
  const badKey = new WxpaySDK({ ...config, apiV3KeyString: 'x'.repeat(32) });
  await assert.rejects(() => badKey.queryRefund('fixture'), {
    kind: 'response',
  });
  const unknownSigner = new WxpaySDK(config);
  certificateSigner = first;
  await assert.rejects(() => unknownSigner.queryRefund('fixture'), {
    kind: 'response',
  });

  certificateSigner = second;
  const badSerial = new WxpaySDK(config);
  certificateOverrides = { serial_no: '12345678' };
  await assert.rejects(() => badSerial.queryRefund('fixture'), {
    kind: 'response',
  });
  const retired = new WxpaySDK(config);
  certificateOverrides = {
    expire_time: new Date(Date.now() - 5_000).toISOString(),
  };
  await assert.rejects(() => retired.queryRefund('fixture'), {
    kind: 'response',
  });
});
