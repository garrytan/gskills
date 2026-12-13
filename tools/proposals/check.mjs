import { isDeepStrictEqual } from "node:util";
import patch from "fast-json-patch";
import { canonical, decode, InvalidProposal, loadContract, pins, requireValid, sha } from "./contract.mjs";
import { checkReply, checkRequest, openEditor } from "./stage.mjs";
import { checkProjection } from "./render.mjs";

function verifyMap(reply, source) {
  requireValid(sha(source.body) === source.revision_sha256, "revised source");
  const body = Buffer.from(source.body);
  const items = reply.stage === "extract" ? reply.payload.proposals : [reply.payload];
  for (const item of items) {
    for (const edge of item.evidence ?? []) {
      const segments = source.map.filter(part =>
        part.start_byte <= edge.start_byte && part.end_byte >= edge.end_byte);
      requireValid(segments.length === 1, "discontinuous evidence");
      const delta = segments[0].body_start_byte - segments[0].start_byte;
      const first = edge.start_byte + delta, last = edge.end_byte + delta;
      requireValid(first >= 0 && last <= body.length &&
        body.subarray(first, last).equals(Buffer.from(edge.quote)), "source quote mismatch");
    }
  }
}

const [schema, corpus] = process.argv.slice(2);
const { validate, vectors } = await loadContract(schema, corpus);
const edit = await openEditor(schema, corpus);
const cases = [];
const otherDefinitions = {};
for (const test of vectors.cases) {
  const sample = vectors.samples[test.sample];
  const kind = sample.definition;
  if (!["request", "response", "book", "social"].includes(kind)) {
    otherDefinitions[kind] = (otherDefinitions[kind] ?? 0) + 1;
    continue;
  }
  const { newDocument: value } = patch.applyPatch(structuredClone(sample.value), test.patch ?? [], true);
  const context = { ...sample.context, ...test.context };
  const bytes = Buffer.from(canonical(value));
  const result = { name: test.name, kind, accepted: false };
  try {
    if (kind === "request") {
      checkRequest(value, validate);
      edit(bytes);
    } else if (kind === "response") {
      const request = vectors.requests[context.request];
      checkRequest(request, validate);
      verifyMap(checkReply(request, bytes, validate), vectors.sources[context.source]);
    } else {
      validate(kind, value);
      checkProjection(kind, value, vectors.sources[context.source].body);
    }
    result.accepted = true;
    result.roundtrip = isDeepStrictEqual(decode(bytes), value);
  } catch (err) {
    if (!(err instanceof InvalidProposal)) throw err;
    result.reason = err.message;
  }
  result.expected = test.valid;
  cases.push(result);
}
const mismatches = cases.filter(row => row.accepted !== row.expected || row.roundtrip === false);
console.log(JSON.stringify({ pins, cases, mismatches, otherDefinitions }, null, 2));
if (mismatches.length) process.exitCode = 1;
