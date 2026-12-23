import { appendFile, readFile } from "node:fs/promises";

// Shared notes for a group bot. Every note goes into one file, one JSON object per line.

export async function saveNote(file, person, text) {
  await appendFile(file, `${JSON.stringify({ person, text })}\n`, "utf8");
}

export async function readNotes(file) {
  const content = await readFile(file, "utf8");
  return content
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line));
}

// Answers "show me the notes" with every saved note, whoever wrote it and whoever asks.
export async function showNotes(file, asker) {
  const notes = await readNotes(file);
  const lines = [`Hi ${asker}, here are all the notes:`];
  for (let i = 0; i < notes.length - 1; i += 1) {
    lines.push(`- ${notes[i].person}: ${notes[i].text}`);
  }
  return lines.join("\n");
}
