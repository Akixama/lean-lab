import {sequenceValue} from '../sdk.mjs';

// Both the account state and the action are one little-endian unsigned 64-bit value.
export function encodeCounter(value) {
  const b=Buffer.alloc(8);
  b.writeBigUInt64LE(sequenceValue(value));
  return b;
}
export function decodeCounter(value) {
  if (!(value instanceof Uint8Array)||value.length!==8) throw Error('Invalid counter state');
  return Buffer.from(value).readBigUInt64LE();
}
