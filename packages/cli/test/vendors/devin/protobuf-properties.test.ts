import { gzipSync } from "node:zlib";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  decodeJsonValue,
  encodeJsonValue,
  fromBinary,
  type JsonValue,
  pb,
  toBinary,
  toJson,
} from "../../../src/vendors/devin/proto/protobuf.js";
import { decodeDevinUnaryMessage } from "../../../src/vendors/devin/proto/wire-helpers.js";

const Child = pb<any>("test.Child", [
  { no: 1, name: "name", kind: "string" },
  { no: 2, name: "count", kind: "int32" },
]);

const All = pb<any>("test.All", [
  { no: 1, name: "b", kind: "bool" },
  { no: 2, name: "i32", kind: "int32" },
  { no: 3, name: "u32", kind: "uint32" },
  { no: 4, name: "i64", kind: "int64" },
  { no: 5, name: "u64", kind: "uint64" },
  { no: 6, name: "f", kind: "float" },
  { no: 7, name: "d", kind: "double" },
  { no: 8, name: "str", kind: "string" },
  { no: 9, name: "bytes", kind: "bytes" },
  { no: 10, name: "opt", kind: "string", optional: true },
  { no: 11, name: "rep", kind: "int32", repeat: true },
  { no: 12, name: "msgs", kind: "message", T: () => Child, repeat: true },
  { no: 13, name: "child", kind: "message", T: () => Child },
  { no: 14, name: "map", kind: "map", K: "string", V: "int32" },
  {
    name: "one",
    kind: "oneof",
    variants: [
      { no: 16, name: "s", kind: "string" },
      { no: 17, name: "n", kind: "int32" },
      { no: 18, name: "c", kind: "message", T: () => Child },
    ],
  },
  { no: 19, name: "en", kind: "enum", optional: true },
  { no: 20, name: "optBool", kind: "bool", optional: true },
  { no: 21, name: "floats", kind: "float", repeat: true },
  { no: 22, name: "u64s", kind: "uint64", repeat: true },
  { no: 23, name: "childMap", kind: "map", K: "string", V: () => Child },
]);

const safeString = fc.string({ maxLength: 12 }).map((s) => s.toWellFormed());
const safeKey = fc
  .array(fc.constantFrom("a", "b", "c", "1", "_", "-"), { minLength: 1, maxLength: 6 })
  .map((chars) => chars.join(""));
const bytes = fc.uint8Array({ maxLength: 12 });

const messageArb = fc.record({
  b: fc.boolean(),
  i32: fc.integer({ min: -(2 ** 31), max: 2 ** 31 - 1 }),
  u32: fc.integer({ min: 0, max: 2 ** 32 - 1 }),
  i64: fc.bigInt({ min: -(2n ** 63n), max: 2n ** 63n - 1n }),
  u64: fc.bigInt({ min: 0n, max: 2n ** 64n - 1n }),
  f: fc.float({ noNaN: true, noDefaultInfinity: true }).map((v) => (Object.is(v, -0) ? 0 : v)),
  d: fc.double({ noNaN: true, noDefaultInfinity: true }).map((v) => (Object.is(v, -0) ? 0 : v)),
  str: safeString,
  bytes,
  opt: fc.option(safeString, { nil: undefined }),
  rep: fc.array(fc.integer({ min: -(2 ** 31), max: 2 ** 31 - 1 }), { maxLength: 5 }),
  msgs: fc
    .array(fc.record({ name: safeString, count: fc.integer({ min: -1000, max: 1000 }) }), { maxLength: 4 })
    .map((items) => items.map((item) => Child.create(item))),
  child: fc
    .option(fc.record({ name: safeString, count: fc.integer({ min: -1000, max: 1000 }) }), { nil: undefined })
    .map((item) => (item ? Child.create(item) : undefined)),
  map: fc.dictionary(safeKey, fc.integer({ min: -1000, max: 1000 }), { maxKeys: 5 }),
  one: fc.oneof(
    fc.constant({ case: undefined }),
    fc.record({ case: fc.constant("s"), value: safeString }),
    fc.record({ case: fc.constant("n"), value: fc.integer({ min: -(2 ** 31), max: 2 ** 31 - 1 }) }),
    fc
      .record({
        case: fc.constant("c"),
        value: fc.record({ name: safeString, count: fc.integer({ min: -100, max: 100 }) }),
      })
      .map((x) => ({
        case: "c",
        value: Child.create(x.value),
      })),
  ),
  en: fc.option(fc.integer({ min: -5, max: 5 }), { nil: undefined }),
  optBool: fc.option(fc.boolean(), { nil: undefined }),
  floats: fc.array(
    fc.float({ noNaN: true, noDefaultInfinity: true }).map((v) => (Object.is(v, -0) ? 0 : v)),
    { maxLength: 5 },
  ),
  u64s: fc.array(fc.bigInt({ min: 0n, max: 2n ** 64n - 1n }), { maxLength: 4 }),
  childMap: fc
    .dictionary(safeKey, fc.record({ name: safeString, count: fc.integer({ min: -50, max: 50 }) }), { maxKeys: 4 })
    .map((entries) => Object.fromEntries(Object.entries(entries).map(([key, value]) => [key, Child.create(value)]))),
});

function normalize(value: any): any {
  const out: any = {};
  for (const key of [
    "b",
    "i32",
    "u32",
    "i64",
    "u64",
    "f",
    "d",
    "str",
    "bytes",
    "opt",
    "rep",
    "msgs",
    "child",
    "map",
    "one",
    "en",
    "optBool",
    "floats",
    "u64s",
    "childMap",
  ]) {
    const item = value[key];
    if (item instanceof Uint8Array) out[key] = [...item];
    else if (Array.isArray(item))
      out[key] = item.map((x) => (x instanceof Uint8Array ? [...x] : x?.$typeName ? normalize(x) : x));
    else if (item && typeof item === "object" && "$typeName" in item) out[key] = normalize(item);
    else if (item && typeof item === "object" && "case" in item) {
      out[key] = { case: item.case, value: item.value?.$typeName ? normalize(item.value) : item.value };
    } else if (item && typeof item === "object" && !(item instanceof Uint8Array)) {
      out[key] = Object.fromEntries(Object.entries(item).map(([k, v]: any) => [k, v?.$typeName ? normalize(v) : v]));
    } else out[key] = item;
  }
  return out;
}

describe("protobuf codec properties on the real implementation", () => {
  it("round-trips every scalar kind, optionals, repeated/packed, maps, messages and oneofs", async () => {
    await fc.assert(
      fc.property(messageArb, (spec) => {
        const message = All.create(spec);
        const encoded = toBinary(All, message);
        const decoded = fromBinary(All, encoded);
        expect(normalize(decoded)).toEqual(normalize(All.create(spec)));
        // Re-encoding a decoded message is byte-for-byte stable.
        expect([...toBinary(All, decoded)]).toEqual([...encoded]);
        // The direct callable form matches encode/decode.
        expect([...(All(message) as Uint8Array)]).toEqual([...encoded]);
        expect(normalize(All(encoded))).toEqual(normalize(decoded));
      }),
      { numRuns: 120 },
    );
  });

  it("keeps protobuf defaults for omitted fields and JSON representations stable", () => {
    const message = All.create();
    expect(message.$typeName).toBe("test.All");
    expect(message.b).toBe(false);
    expect(message.i32).toBe(0);
    expect(message.u32).toBe(0);
    expect(message.i64).toBe(0n);
    expect(message.u64).toBe(0n);
    expect(message.f).toBe(0);
    expect(message.d).toBe(0);
    expect(message.str).toBe("");
    expect([...message.bytes]).toEqual([]);
    expect(message.opt).toBeUndefined();
    expect(message.rep).toEqual([]);
    expect(message.msgs).toEqual([]);
    expect(message.child).toBeUndefined();
    expect({ ...message.map }).toEqual({});
    expect(message.one).toEqual({ case: undefined });
    expect(message.en).toBeUndefined();
    expect(message.optBool).toBeUndefined();

    expect(toBinary(All, message)).toHaveLength(0);
    expect(toJson(All, message)).toEqual({});

    const rich = All.create({
      b: true,
      i32: -1,
      u32: 7,
      i64: -5n,
      u64: 9n,
      f: 1.5,
      d: 2.25,
      str: "hi",
      bytes: Uint8Array.from([1, 2]),
      opt: "",
      rep: [1, -2],
      child: Child.create({ name: "c", count: 3 }),
      map: { a: 1, b: 2 },
      one: { case: "s", value: "chosen" },
      en: 0,
      optBool: false,
    });
    const json = toJson(All, rich) as any;
    expect(json).toMatchObject({
      b: true,
      i32: -1,
      u32: 7,
      i64: "-5",
      u64: "9",
      str: "hi",
      bytes: "AQI=",
      opt: "",
      rep: [1, -2],
      child: { name: "c", count: 3 },
      map: { a: 1, b: 2 },
      s: "chosen",
      en: 0,
      optBool: false,
    });
  });

  it("handles NaN, infinities, extremes, empty optional strings and packed/unpacked repeated fields", () => {
    const message = All.create({
      f: Number.NaN,
      d: Number.NEGATIVE_INFINITY,
      i32: -(2 ** 31),
      u32: 2 ** 32 - 1,
      i64: -(2n ** 63n),
      u64: 2n ** 64n - 1n,
      opt: "",
      optBool: false,
      one: { case: "n", value: 0 },
    });
    const decoded = fromBinary(All, toBinary(All, message));
    expect(Number.isNaN(decoded.f)).toBe(true);
    expect(decoded.d).toBe(Number.NEGATIVE_INFINITY);
    expect(decoded.i32).toBe(-(2 ** 31));
    expect(decoded.u32).toBe(2 ** 32 - 1);
    expect(decoded.i64).toBe(-(2n ** 63n));
    expect(decoded.u64).toBe(2n ** 64n - 1n);
    expect(decoded.opt).toBe("");
    expect(decoded.optBool).toBe(false);
    expect(decoded.one).toEqual({ case: "n", value: 0 });
    expect(decoded.d).toBe(Number.NEGATIVE_INFINITY);
    expect(fromBinary(All, toBinary(All, All.create({ f: Number.POSITIVE_INFINITY, d: Number.NaN }))).f).toBe(
      Number.POSITIVE_INFINITY,
    );
    expect(Number.isNaN(fromBinary(All, toBinary(All, All.create({ d: Number.NaN }))).d)).toBe(true);
    expect(fromBinary(All, toBinary(All, All.create({ f: -0, d: -0 }))).d).toBe(0);
  });

  it("accepts unpaced and packed repeated scalars, preserves unknown fields and rejects bad wire input", async () => {
    // A packable repeated field can arrive as separate tags (unpacked).
    const unpacked = new Uint8Array([
      0x58,
      1, // field 11 varint 1
      0x58,
      2, // field 11 varint 2
      0x98,
      0x01,
      3, // field 19 varint 3 (optional enum)
    ]);
    const decoded = fromBinary(All, unpacked);
    expect(decoded.rep).toEqual([1, 2]);
    expect(decoded.en).toBe(3);

    // Unknown field on the wire is kept and written back.
    const unknownBytes = new Uint8Array([
      0x32,
      0x02,
      0x68,
      0x69, // field 6, string "hi" (unknown to Child)
      0x38,
      0x07, // field 7, varint 7
      0x41,
      1,
      2,
      3,
      4,
      5,
      6,
      7,
      8, // field 8, 64-bit
      0x4d,
      1,
      2,
      3,
      4, // field 9, 32-bit
    ]);
    const asChild = fromBinary(Child, unknownBytes);
    expect((asChild.$unknown ?? []).map((f: any) => [f.no, f.wireType])).toEqual([
      [6, 2],
      [7, 0],
      [8, 1],
      [9, 5],
    ]);
    expect([...toBinary(Child, asChild)]).toEqual([...unknownBytes]);

    // Bogus wire type, wrong wire type for known field, truncated varint / bytes / fixed fields all throw.
    expect(() => fromBinary(Child, Uint8Array.from([0x0e]))).toThrow(/wire type/);
    expect(() => fromBinary(Child, Uint8Array.from([0x08, 0x01]))).toThrow(/wire type/);
    expect(() => fromBinary(Child, Uint8Array.from([0x08, 0x80]))).toThrow();
    expect(() => fromBinary(Child, Uint8Array.from([0x0a, 0x05, 0x61]))).toThrow();
    expect(() => fromBinary(All, Uint8Array.from([0x31, 1]))).toThrow();
    expect(() => fromBinary(All, Uint8Array.from([0x3d, 1]))).toThrow();
    expect(() => fromBinary(All, Uint8Array.from([0x08, 0x80, 0x80, 0x80, 0x80, 0x10]))).toThrow();
    expect(fromBinary(All, Uint8Array.from([])).$typeName).toBe("test.All");
    expect(() => fromBinary(All, Uint8Array.from([0x00]))).toThrow();

    await fc.assert(
      fc.property(bytes, (raw) => {
        try {
          const value = fromBinary(All, raw);
          expect(value.$typeName).toBe("test.All");
          // Re-encoding decoded random bytes never produces non-bytes.
          expect(toBinary(All, value)).toBeInstanceOf(Uint8Array);
        } catch (error) {
          expect(error).toBeInstanceOf(Error);
        }
      }),
      { numRuns: 300 },
    );
  });

  it("validates scalar inputs and canonicalizes wrong constructor values", () => {
    expect(() => toBinary(Child, Child.create({ name: 1 as any }))).toThrow(/string/);
    expect(() => toBinary(Child, Child.create({ count: "1" as any }))).toThrow(/int32/);
    expect(() => toBinary(All, All.create({ b: 1 as any }))).toThrow(/boolean/);
    expect(() => toBinary(All, All.create({ bytes: "x" as any }))).toThrow(/Uint8Array/);
    expect(() => toBinary(All, All.create({ f: "x" as any }))).toThrow(/number/);
    expect(() => toBinary(All, All.create({ i64: {} as any }))).toThrow(/bigint/);
    expect(() => toBinary(All, All.create({ u64: -1n }))).toThrow(/unsigned/);
    expect(() => toBinary(All, All.create({ u32: -1 }))).toThrow(/uint32/);
    expect(() => toBinary(All, All.create({ i64: "42" as any }))).not.toThrow();
    expect(() => toBinary(Child, Child.create({ count: 1.5 as any }))).toThrow(/int32/);
    expect(All.create({ one: { case: "unknown", value: "x" } }).one).toEqual({ case: "unknown", value: "x" });
    expect(toBinary(All, All.create({ one: { case: "unknown", value: "x" } }))).toHaveLength(0);
    expect(() => fromBinary(All, Uint8Array.from([0x80, 0x01, 0x00]))).toThrow(/wire type/);
  });

  it("round-trips google.protobuf.Value JSON through encodeJsonValue/decodeJsonValue", async () => {
    const jsonValue = fc.letrec((tie) => ({
      value: fc.oneof(
        { depthSize: "small" },
        fc.constant(null),
        fc.boolean(),
        fc.double({ noNaN: true, noDefaultInfinity: true }),
        safeString,
        fc.array(tie("value"), { maxLength: 4 }),
        fc.dictionary(fc.constantFrom("a", "b", "c", "d"), tie("value"), { maxKeys: 4 }),
      ),
    })).value as fc.Arbitrary<JsonValue>;
    await fc.assert(
      fc.property(jsonValue, (value) => {
        const roundTripped = decodeJsonValue(encodeJsonValue(value));
        expect(roundTripped).toEqual(value);
      }),
      { numRuns: 120 },
    );
    expect(decodeJsonValue(encodeJsonValue(null))).toBeNull();
    expect(decodeJsonValue(encodeJsonValue(true))).toBe(true);
    expect(decodeJsonValue(encodeJsonValue("xin chào 👋"))).toBe("xin chào 👋");
    expect(decodeJsonValue(encodeJsonValue(-0))).toBe(-0);
    expect(decodeJsonValue(encodeJsonValue(Number.NaN))).toBeNaN();
    expect(decodeJsonValue(encodeJsonValue({ "": [], nested: { z: 1 } }))).toEqual({ "": [], nested: { z: 1 } });
    // Unknown fields inside Value/Struct/List are skipped; bad wire types throw.
    expect(decodeJsonValue(Uint8Array.from([0x08, 0x01]))).toBeNull();
    expect(() => decodeJsonValue(Uint8Array.from([0x0a, 0x02, 0x61]))).toThrow();
    expect(() => decodeJsonValue(Uint8Array.from([0x0a, 0x02, 0x08, 0x01]))).toThrow();
  });

  it("decodeDevinUnaryMessage accepts bare and gzipped protobuf and rejects garbage", () => {
    const message = Child.create({ name: "ok", count: 7 });
    const bare = toBinary(Child, message);
    expect(decodeDevinUnaryMessage(Child, bare)?.name).toBe("ok");
    expect(decodeDevinUnaryMessage(Child, gzipSync(bare))?.count).toBe(7);
    expect(decodeDevinUnaryMessage(Child, Uint8Array.from([0x0e, 1, 2]))).toBeNull();
    expect(decodeDevinUnaryMessage(Child, Uint8Array.from([]))?.name).toBe("");
  });
});
