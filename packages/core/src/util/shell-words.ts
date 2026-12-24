export function shellWords(command: string): string[] | null {
  // The hook commands gskills writes for PowerShell and cmd.exe, where a backslash is only a backslash.
  if (process.platform === 'win32') {
    if (/^[\w:\\.~-]+(?: "[^"]*")+$/.test(command)) return command.slice(0, -1).split(/" "| "/);
    if (/^&(?: '(?:[^']|'')*')+$/.test(command)) return [...command.matchAll(/ '((?:[^']|'')*)'/g)].map((m) => m[1]!.replaceAll("''", "'"));
  }
  const words: string[] = [];
  let word: string | null = null;
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (c === ' ' || c === '\t' || c === '\n') { if (word !== null) words.push(word); word = null; continue; }
    word ??= '';
    if (c === "'") {
      const close = command.indexOf("'", i + 1);
      if (close < 0) return null;
      word += command.slice(i + 1, close);
      i = close;
    } else if (c === '"') {
      let j = i + 1;
      for (; j < command.length && command[j] !== '"'; j++) {
        if (command[j] === '\\' && j + 1 < command.length && '$`"\\\n'.includes(command[j + 1]!)) j++;
        word += command[j];
      }
      if (j >= command.length) return null;
      i = j;
    } else if (c === '\\' && i + 1 < command.length) {
      word += command[++i];
    } else {
      word += c;
    }
  }
  if (word !== null) words.push(word);
  return words;
}
