import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseStrictWorkerResponseJson, validateWorkerResponse } from "../verifier/schema.mjs";

describe("validateWorkerResponse & parseStrictWorkerResponseJson", () => {
  it("accepts valid plain objects and strict JSON strings", () => {
    const okObj = validateWorkerResponse({ question_id: "q-001", answer: "FA-123:FB-456:abcdef01" }, "q-001");
    assert.equal(okObj.ok, true);
    assert.deepEqual(okObj.value, { question_id: "q-001", answer: "FA-123:FB-456:abcdef01" });

    const okJson = validateWorkerResponse('{"question_id":"q-001","answer":"FA-123:FB-456:abcdef01"}', "q-001");
    assert.equal(okJson.ok, true);
    assert.deepEqual(okJson.value, { question_id: "q-001", answer: "FA-123:FB-456:abcdef01" });

    const okNullProto = Object.create(null);
    okNullProto.question_id = "q-001";
    okNullProto.answer = "val";
    assert.equal(validateWorkerResponse(okNullProto, "q-001").ok, true);
  });

  it("rejects missing keys, extra keys, non-strings, empty strings, and question_id mismatches", () => {
    assert.equal(validateWorkerResponse({ question_id: "q-001" }, "q-001").ok, false);
    assert.equal(validateWorkerResponse({ answer: "val" }, "q-001").ok, false);
    assert.equal(validateWorkerResponse({ question_id: "q-001", answer: "val", extra: "nope" }, "q-001").ok, false);
    assert.equal(validateWorkerResponse({ question_id: "q-001", answer: 42 }, "q-001").ok, false);
    assert.equal(validateWorkerResponse({ question_id: "q-001", answer: "" }, "q-001").ok, false);
    assert.equal(validateWorkerResponse({ question_id: "q-001", answer: "   " }, "q-001").ok, false);
    assert.equal(validateWorkerResponse({ question_id: "q-002", answer: "val" }, "q-001").error, "response_question_id_mismatch");
    assert.equal(validateWorkerResponse(null, "q-001").ok, false);
    assert.equal(validateWorkerResponse(["q-001", "val"], "q-001").ok, false);
  });

  it("rejects prototype pollution keys, non-plain prototypes, accessors, and symbol keys", () => {
    const parsedProto = JSON.parse('{"question_id":"q-001","answer":"val","__proto__":{"polluted":true}}');
    assert.equal(validateWorkerResponse(parsedProto, "q-001").error, "response_forbidden_prototype_key");

    assert.equal(validateWorkerResponse({ question_id: "q-001", answer: "val", constructor: "x" }, "q-001").error, "response_forbidden_prototype_key");
    assert.equal(validateWorkerResponse({ question_id: "q-001", answer: "val", prototype: "x" }, "q-001").error, "response_forbidden_prototype_key");

    const customProto = Object.create({ inherited: "sneaky" });
    customProto.question_id = "q-001";
    customProto.answer = "val";
    assert.equal(validateWorkerResponse(customProto, "q-001").error, "response_non_plain_prototype");

    const withGetter = { question_id: "q-001" };
    Object.defineProperty(withGetter, "answer", { enumerable: true, get() { return "val"; } });
    assert.equal(validateWorkerResponse(withGetter, "q-001").error, "response_invalid_property_descriptor");

    const withSym = { question_id: "q-001", answer: "val", [Symbol("s")]: 1 };
    assert.equal(validateWorkerResponse(withSym, "q-001").error, "response_symbol_key_forbidden");
  });

  it("rejects duplicate JSON keys, unicode-escaped proto keys, unclosed objects, and trailing garbage", () => {
    assert.equal(parseStrictWorkerResponseJson('{"question_id":"q-001","answer":"wrong","answer":"right"}').error, "response_duplicate_key");
    assert.equal(parseStrictWorkerResponseJson('{"question_id":"q-001","answer":"wrong","\\u0061nswer":"right"}').error, "response_duplicate_key");
    assert.equal(parseStrictWorkerResponseJson('{"question_id":"q-001","answer":"ok","\\u005f\\u005fproto\\u005f\\u005f":"x"}').error, "response_forbidden_prototype_key");
    assert.equal(parseStrictWorkerResponseJson('{"question_id":"q-001","answer":"ok",').error, "response_unclosed_object");
    assert.equal(parseStrictWorkerResponseJson('{"question_id":"q-001","answer":"ok",}').error, "response_invalid_key_token");
    assert.equal(parseStrictWorkerResponseJson('{"question_id":"q-001","answer":"ok"} extra').error, "response_trailing_data");
    assert.equal(parseStrictWorkerResponseJson('{"question_id":"q-001","answer":123}').error, "response_value_must_be_string");
  });
});
