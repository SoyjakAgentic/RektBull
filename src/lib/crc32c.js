/**
 * CRC32C (Castagnoli, reflected polynomial 0x82F63B78), the checksum Google Cloud KMS uses to check that a request
 * reached it intact and that its answer reached us intact. KMS checks what we send only when we send its checksum
 * (`digestCrc32c`, `dataCrc32c`), and says so in `verifiedDigestCrc32c` / `verifiedDataCrc32c`; its signature comes with
 * `signatureCrc32c`, which we check ourselves.
 */
const TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0x82f63b78 : c >>> 1;
  TABLE[n] = c >>> 0;
}

/** The CRC32C of these bytes, as an unsigned 32-bit number. */
function crc32c(bytes) {
  let c = 0xffffffff;
  for (const b of bytes) c = TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** True when KMS's checksum field (an Int64Value: { value } as a number, string or Long) is the CRC32C of bytes. */
function matches(field, bytes) {
  const v = field && typeof field === 'object' ? field.value : undefined;
  if (v === undefined || v === null) return false;
  return String(v) === String(crc32c(bytes));
}

module.exports = { crc32c, matches };
