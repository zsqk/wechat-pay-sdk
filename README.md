# 微信支付 V3 SDK

适用于微信支付 API V3 的 TypeScript SDK。运行时使用 Fetch、Web Crypto、
`AbortSignal` 和文本编码等 Web 标准 API，支持 Deno、Node.js 22.12+，
以及具备这些 API 的浏览器安全上下文和 Worker。

实际支付、退款和证书下载需要商户密钥，应从可信的服务端发起。
浏览器和小程序应调用自己的后端。浏览器可以运行 SDK，接口仍受跨域规则约束。

## 安装

Deno 项目可从 JSR 安装。

```sh
deno add jsr:@zsqk/wechat-pay-sdk
```

使用 npm 的项目也可从 JSR 安装，浏览器项目可通过 bundler 打包。

```sh
npx jsr add @zsqk/wechat-pay-sdk
```

## 查询退款

以下示例在服务端运行。商户私钥从服务端安全配置读取。微信支付公钥及其 ID
从微信商户平台获取。

```ts
import { WxpaySDK } from '@zsqk/wechat-pay-sdk';

const wxpay = new WxpaySDK({
  mchid: '商户号',
  rsaSN: '商户 API 证书序列号',
  keyString: '商户 API 证书私钥的 PKCS#8 Base64 内容',
  platformPublicKey: {
    id: 'PUB_KEY_ID_...',
    pem: '与 ID 对应的微信支付公钥 PEM',
  },
  verifyResponses: true,
});

const refund = await wxpay.queryRefund(
  '商户退款单号',
  AbortSignal.timeout(10_000),
);
```

## 验签模式

| 模式             | 配置                                                                                                                            |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| 微信支付公钥     | 提供 `platformPublicKey.id` 和 `platformPublicKey.pem`，SDK 默认开启响应验签。                                                  |
| 微信支付平台证书 | 提供 32 字节的商户 API V3 密钥 `apiV3KeyString`，并设定 `verifyResponses: true`。SDK 会验证证书下载响应，并管理证书缓存及轮换。 |

平台证书和公钥的切换期可同时配置两种方式。SDK 根据响应头 `Wechatpay-Serial`
选择验签密钥。商户私钥用于请求签名，商户 API V3 密钥用于解密证书。

## 支持的操作

- `prepay()` 创建 JSAPI 预支付单。
- `queryByID()` 或 `queryByOutTradeNo()` 查询原交易。
- `refunds()`
  申请退款。结果未确认时，应使用原商户退款单号查询，按原单号处理重试。
- `queryRefund()`
  按商户退款单号查单。调用方应核对原交易、金额和入账方，再推进本地账务。
- `getCertificates()` 下载并解密平台证书。
- `request()` 发送其他 V3 请求。

请求出错时，可读取 `WxpayRequestError` 的 `kind`、`status` 和 `code`。
开启验签且调用方未提供取消信号时，默认使用 30 秒的请求截止时间。

[微信支付 API V3 文档](https://pay.wechatpay.cn/doc/v3/merchant/4012365342)
