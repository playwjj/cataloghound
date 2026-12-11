/**
 * Accept an integer given as a JSON number or as an integer string ("42",
 * "-3") and convert it to a number; anything else passes through untouched
 * and fails @IsInt as before. Mirrors the price amount, which is declared a
 * decimal string but also accepts a JSON number: scalar fields take the
 * value in either of its two JSON spellings.
 */
export const toIntValue = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' && /^-?\d+$/.test(value.trim()) ? Number(value.trim()) : value;

/** Query-string boolean: "true" / "1" are true, anything else false; absent stays undefined. */
export const toBoolean = ({ value }: { value: unknown }) =>
  value === undefined ? undefined : value === true || value === 'true' || value === '1';
