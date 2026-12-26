/** A pattern that only runs when the text could match it. */
export interface CuedPattern {
  test: (text: string) => boolean;
}

/**
 * Skip a long pattern when the text holds none of the pieces every match needs. The first run of a
 * long pattern compiles it, which takes milliseconds in a new process, and most turns need few of them.
 * `cues` must cover every alternative of `re`: lower-case pieces, or a short pattern.
 */
export function cued(cues: readonly string[] | RegExp, re: RegExp | CuedPattern): CuedPattern {
  return {
    test: text => {
      if (cues instanceof RegExp) return cues.test(text) && re.test(text);
      const lower = text.toLowerCase();
      return cues.some(cue => lower.includes(cue)) && re.test(text);
    },
  };
}
