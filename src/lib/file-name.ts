/**
 * Control characters, and invisible ones that can reorder or disguise a name, such as U+202E.
 * Not among them are a single U+200C or U+200D between two visible characters:
 * Persian words and joined emoji are written with them.
 */
export const HIDDEN_CHARACTERS =
  /(?!(?<=[^\p{Cc}\p{Cf}\s])[\u200c\u200d][^\p{Cc}\p{Cf}\s])[\p{Cc}\p{Cf}]/gu;

/** A file name as it may be shown or saved. Names stored before they were refused can still hold such characters. */
export const visibleName = (name: string) => name.replace(HIDDEN_CHARACTERS, "") || "download";
