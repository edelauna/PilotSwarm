/** Public-safe text constraint shared by normalization and durable owner storage. */
export function isPublicOutcomeText(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= 4096 &&
        Buffer.from(value).toString('utf8') === value &&
        !/https?:|\bbearer\s|\bauthorization\s*:|[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028\u2029]|\p{Cf}/iu.test(value);
}
export const WITHHELD_COMPLETED_RESULT = 'Operation completed. Result withheld because it did not satisfy the safe result contract.';
