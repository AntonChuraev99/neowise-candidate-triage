// trim() пропускает невидимые символы (U+200B, U+0000), а для менеджера такой текст пуст.
const VISIBLE = /[^\s\p{Cc}\p{Default_Ignorable_Code_Point}]/u;

export function hasText(value) {
  return typeof value === "string" && VISIBLE.test(value);
}
