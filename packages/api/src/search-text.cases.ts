/**
 * The literal-substring cases the search fold must answer.
 */
export const SEARCH_TEXT_CASES = [
  ["ÉCOLE", "é", true],
  ["école", "ÉCOLE", true],
  ["école", "ecole", true],
  ["ДМИТРИЙ", "дм", true],
  ["ΟΣ", "ος", true],
  ["ος", "ΟΣ", true],
  ["Straẞe", "straße", true],
  ["straße", "STRASSE", true],
  ["Søren café Æsir", "soren cafe aesir", true],
  ["cafe\u0301", "café", true],
  ['Café "été" [2026].', 'cafe "ete" [2026].', true],
  ["東京 🐈", "京 🐈", true],
  ["𐐀", "𐐨", true],
  // Lost while the query folded in JavaScript and the column in SQL.
  ["Ί", "Ί", true],
  ["ΐ", "ΐ", true],
  ["ϊ", "ϊ", true],
  ["50%_off\\", "%_off\\", true],
  ["50X_off\\", "%_off\\", false],
  ["x[*?]y", "[*?]", true],
  ["xanythingy", "*?", false],
  ["x[a-z]y", "[a-z]", true],
  ["xay", "[a-z]", false],
  ["x]y", "]", true],
  ["x^y", "^", true],
  ["anything", "x' OR 1=1 --", false],
  ["needle", "needle\0suffix", false],
  ["needle]", "needle\0]", false],
] as const;
