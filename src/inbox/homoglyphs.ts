// Visual deception in a subject line (#411): a word that mixes the Latin alphabet with Cyrillic
// or Greek lookalike letters, invisible format characters slipped between letters, or fullwidth /
// mathematical forms that imitate ASCII letters and digits. Pure checks over the subject string —
// scripts come from Unicode property escapes and the lookalike ranges are spelled out below, so no
// table needs keeping in step. Only the subject is judged: a display name or a body written in a
// mixed script is the sender's own business here.

const latin = /\p{Script=Latin}/u;
const cyrillicOrGreek = /\p{Script=Cyrillic}|\p{Script=Greek}/u;
const letter = /\p{L}/u;

// Zero-width and format characters (signal B): U+200B ZERO WIDTH SPACE, U+200C ZERO WIDTH
// NON-JOINER, U+200E and U+200F marks, U+202A-U+202E embeddings and override, U+2060-U+2064
// invisible operators, and U+FEFF. U+200D ZERO WIDTH JOINER is judged by its neighbours in
// `hasFormatCharacters`: it joins emoji sequences legitimately and is only deceptive next to a
// letter.
const formatCharacters = /[\u200B\u200C\u200E\u200F\u202A-\u202E\u2060-\u2064\uFEFF]/u;

// Fullwidth digits and Latin letters, then the mathematical alphanumeric Latin letters and digits
// (signal C): each styled set of A-Z and a-z is one contiguous run of 52 code points in the
// Mathematical Alphanumeric Symbols block, and the five styled digit sets follow contiguously.
// Fullwidth punctuation is deliberately absent: in CJK subjects it is ordinary punctuation.
const lookalikeForms =
  /[\uFF10-\uFF19\uFF21-\uFF3A\uFF41-\uFF5A\u{1D400}-\u{1D433}\u{1D434}-\u{1D467}\u{1D468}-\u{1D49B}\u{1D49C}-\u{1D4CF}\u{1D4D0}-\u{1D503}\u{1D504}-\u{1D537}\u{1D538}-\u{1D56B}\u{1D56C}-\u{1D59F}\u{1D5A0}-\u{1D5D3}\u{1D5D4}-\u{1D607}\u{1D608}-\u{1D63B}\u{1D63C}-\u{1D66F}\u{1D670}-\u{1D6A3}\u{1D7CE}-\u{1D7FF}]/u;

function mixesScripts(subject: string): boolean {
  for (const match of subject.matchAll(/\p{L}+/gu)) {
    let hasLatin = false;
    let hasCyrillicOrGreek = false;
    for (const character of match[0]) {
      hasLatin = hasLatin || latin.test(character);
      hasCyrillicOrGreek = hasCyrillicOrGreek || cyrillicOrGreek.test(character);
    }
    if (hasLatin && hasCyrillicOrGreek) {
      return true;
    }
  }
  return false;
}

function hasFormatCharacters(subject: string): boolean {
  if (formatCharacters.test(subject)) {
    return true;
  }
  const characters = Array.from(subject);
  return characters.some(
    (character, index) =>
      character === "\u200D" &&
      (letter.test(characters[index - 1] ?? "") || letter.test(characters[index + 1] ?? "")),
  );
}

/**
 * Why this subject asks for spam, or null when it shows none of the three deceptions. A word is a
 * maximal run of Unicode letters: pure Latin (Polish and German words included), pure Cyrillic,
 * pure Greek and scripts outside this rule's scope never fire on their own — only a run that mixes
 * Latin with Cyrillic or Greek does.
 */
export function subjectDeception(subject: string): string | null {
  if (mixesScripts(subject)) {
    return "subject mixes Latin letters with Cyrillic or Greek letters in one word";
  }
  if (hasFormatCharacters(subject)) {
    return "subject contains invisible formatting characters";
  }
  return lookalikeForms.test(subject)
    ? "subject uses fullwidth or mathematical letters or digits that imitate ASCII"
    : null;
}
