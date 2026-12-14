/**
 * Google Cloud KMS's own wire format, for the test fakes: every request and answer goes through the same protobuf
 * encoder and decoder the real client uses (@google-cloud/kms's protos, loaded with google-gax's options), so a fake
 * sees exactly the fields KMS would see, and the code under test gets exactly the fields the real client would give it:
 * unset bools as false, unset messages as null, 64-bit numbers as strings. Without this, a fake can hand back a field
 * production never sees (an absent flag as undefined instead of false), and a bug in the checks hides behind it.
 *
 * The fakes also behave as KMS does on its integrity fields: a request checksum is checked only when one is sent, and
 * the answer reports whether it was; every signature and public key comes with its own checksum.
 */
// The versions @google-cloud/kms itself loads (they're its dependencies, not ours).
const from = (name, parent) => require(require.resolve(name, { paths: [require.resolve(parent)] }));
const gax = from('google-gax', '@google-cloud/kms');
const loader = from('@grpc/proto-loader', require.resolve('google-gax', { paths: [require.resolve('@google-cloud/kms')] }));
const { GrpcClient } = gax;
const { crc32c } = require('../../src/lib/crc32c');

const svc = loader.fromJSON(require('@google-cloud/kms/build/protos/protos.json'), GrpcClient.defaultOptions())['google.cloud.kms.v1.KeyManagementService'];
const through = (method, kind, msg) => method[`${kind}Deserialize`](method[`${kind}Serialize`](msg));

/** The request as KMS decodes it, after it has gone over the wire. */
const request = (rpc, req) => through(svc[rpc], 'request', req);
/** The answer as the client decodes it. */
const response = (rpc, res) => through(svc[rpc], 'response', res);

/** True when the request carried a checksum and it matches what arrived, as KMS checks it. */
const verified = (field, bytes) => field != null && String(field.value) === String(crc32c(bytes));

/**
 * Wraps a fake's getPublicKey, asymmetricSign, encrypt and decrypt in the real wire format and KMS's integrity fields. The fake's own
 * functions get the decoded request and return { pem, algorithm } or { signature } (with `name` taken from the request
 * unless they give one). It replaces those two functions on the fake itself and returns it. `tamper` changes the answer
 * after KMS made it, as a corrupted reply would be.
 */
function wire(fake, { tamper } = {}) {
  const { getPublicKey, asymmetricSign, encrypt, decrypt } = fake;
  if (encrypt) {
    fake.encrypt = async req => {
      const r = request('Encrypt', req);
      const [out] = await encrypt.call(fake, r);
      const ciphertext = Buffer.from(out.ciphertext);
      let res = {
        ...out, ciphertext, ciphertextCrc32c: { value: crc32c(ciphertext) },
        verifiedPlaintextCrc32c: verified(r.plaintextCrc32c, r.plaintext),
        verifiedAdditionalAuthenticatedDataCrc32c: r.additionalAuthenticatedData?.length ? verified(r.additionalAuthenticatedDataCrc32c, r.additionalAuthenticatedData) : false,
      };
      if (tamper?.encrypt) res = tamper.encrypt(res);
      return [response('Encrypt', res)];
    };
  }
  if (decrypt) {
    fake.decrypt = async req => {
      const r = request('Decrypt', req);
      // KMS refuses a request whose checksums were sent and don't match what arrived.
      if (r.ciphertextCrc32c != null && !verified(r.ciphertextCrc32c, r.ciphertext)) throw Object.assign(new Error('ciphertext checksum mismatch'), { code: 3 });
      if (r.additionalAuthenticatedDataCrc32c != null && !verified(r.additionalAuthenticatedDataCrc32c, r.additionalAuthenticatedData)) throw Object.assign(new Error('aad checksum mismatch'), { code: 3 });
      const [out] = await decrypt.call(fake, r);
      const plaintext = Buffer.from(out.plaintext);
      let res = { ...out, plaintext, plaintextCrc32c: { value: crc32c(plaintext) } };
      if (tamper?.decrypt) res = tamper.decrypt(res);
      return [response('Decrypt', res)];
    };
  }
  if (getPublicKey) {
    fake.getPublicKey = async req => {
      const r = request('GetPublicKey', req);
      const [pub] = await getPublicKey.call(fake, r);
      let res = { name: r.name, ...pub, pemCrc32c: { value: crc32c(Buffer.from(pub.pem, 'utf8')) } };
      if (tamper?.getPublicKey) res = tamper.getPublicKey(res);
      return [response('GetPublicKey', res)];
    };
  }
  if (asymmetricSign) {
    fake.asymmetricSign = async req => {
      const r = request('AsymmetricSign', req);
      const [signed] = await asymmetricSign.call(fake, r);
      const signature = Buffer.from(signed.signature);
      let res = {
        name: r.name,
        ...signed,
        signature,
        signatureCrc32c: { value: crc32c(signature) },
        verifiedDigestCrc32c: r.digest ? verified(r.digestCrc32c, r.digest.sha256 || r.digest.sha384 || r.digest.sha512) : false,
        verifiedDataCrc32c: r.data?.length ? verified(r.dataCrc32c, r.data) : false,
      };
      if (tamper?.asymmetricSign) res = tamper.asymmetricSign(res);
      return [response('AsymmetricSign', res)];
    };
  }
  return fake;
}

module.exports = { wire, request, response, verified };
