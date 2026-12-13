import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { canonical, decode, loadContract, requireValid, sha } from "./contract.mjs";

export function checkSpans(text, edges) {
  const bytes = Buffer.from(text);
  const seen = new Set();
  for (const { start_byte: start, end_byte: end, quote } of edges) {
    const range = `${start}:${end}`;
    requireValid(!seen.has(range), "repeated evidence");
    seen.add(range);
    requireValid(Number.isSafeInteger(start) && Number.isSafeInteger(end) &&
      start >= 0 && start < end && end <= bytes.length &&
      bytes.subarray(start, end).equals(Buffer.from(quote)), "incorrect byte range");
  }
  requireValid(edges.filter(edge => edge.relation === "primary").length === 1, "expected one primary");
}

export function checkRequest(request, validate) {
  validate("request", request);
  const { input_sha256, ...content } = request;
  requireValid(input_sha256 === sha(canonical(content)), "request fingerprint mismatch");
  const { text, prior } = request.payload;
  if (prior) checkSpans(text, prior.evidence);
}

export function checkReply(request, bytes, validate) {
  requireValid(bytes.length <= 262144, "response too large");
  const response = decode(bytes);
  validate("response", response);
  const { payload, ...header } = response;
  const { payload: input, ...expected } = request;
  requireValid(canonical(header) === canonical(expected), "different request");
  if (request.stage === "extract") {
    const keys = new Set(payload.proposals.map(item => item.key));
    requireValid(keys.size === payload.proposals.length, "duplicate proposal key");
    for (const item of payload.proposals) checkSpans(input.text, item.evidence);
  } else {
    requireValid(payload.key === input.prior.key, "wrong proposal key");
    if (request.stage === "rewrite") checkSpans(input.text, payload.evidence);
  }
  return response;
}

function extract(text) {
  const sentence = /^[^\r\n.!?]{1,2047}\.$/mu.exec(text);
  if (!sentence) return { proposals: [] };
  const quote = sentence[0];
  const start = Buffer.byteLength(text.slice(0, sentence.index));
  const edge = { relation: "primary", start_byte: start, end_byte: start + Buffer.byteLength(quote), quote };
  return { proposals: [{ key: "excerpt", idea_type: "quote", title: "Source excerpt", claim: quote, evidence: [edge] }] };
}

function draft(stage, { text, prior }) {
  if (stage === "extract") return extract(text);
  if (stage === "rewrite") {
    const { key, claim, evidence } = prior;
    return { key, title: "Revisited excerpt", claim, evidence };
  }
  const components = { mechanism: 24, reuse: 20, example: 15, support_limits: 12, originality: 8 };
  const reasons = Object.fromEntries(Object.keys(components).map(key => [key, `Synthetic calibration: ${key}`]));
  return { key: prior.key, components, reasons };
}

function propose(bytes, validate) {
  const request = decode(bytes);
  checkRequest(request, validate);
  const { payload, ...header } = request;
  const response = { ...header, payload: draft(request.stage, payload) };
  return checkReply(request, Buffer.from(canonical(response)), validate);
}

export async function openEditor(schema, vectors) {
  const { validate } = await loadContract(schema, vectors);
  return bytes => propose(bytes, validate);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const edit = await openEditor(...process.argv.slice(2));
    process.stdout.write(canonical(edit(readFileSync(0))));
  } catch {
    process.stderr.write("Proposal refused: check the pinned pair and stage input.\n");
    process.exitCode = 1;
  }
}
