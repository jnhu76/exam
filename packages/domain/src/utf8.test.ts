import { describe, expect, it } from "vitest";
import { utf8ByteLength } from "./utf8.js";

describe("utf8ByteLength", () => {
  it("counts ASCII as 1 byte per char", () => {
    expect(utf8ByteLength("hello")).toBe(5);
    expect(utf8ByteLength("")).toBe(0);
  });

  it("counts 2-byte UTF-8 (Latin extended)", () => {
    // 'é' is U+00E9 -> 2 bytes in UTF-8.
    expect(utf8ByteLength("ééé")).toBe(6);
  });

  it("counts 3-byte UTF-8 (CJK)", () => {
    // '中' is U+4E2D -> 3 bytes in UTF-8.
    expect(utf8ByteLength("中文")).toBe(6);
  });

  it("counts 4-byte UTF-8 (astral plane / emoji)", () => {
    // '🚀' is U+1F680 -> 4 bytes in UTF-8 (2 UTF-16 code units).
    expect(utf8ByteLength("🚀")).toBe(4);
    expect(utf8ByteLength("🚀🚀")).toBe(8);
  });

  it("handles mixed ASCII / 2-byte / 3-byte / 4-byte content consistently", () => {
    // "a中é🚀" = 1 (a) + 3 (中) + 2 (é) + 4 (🚀) = 10 bytes.
    expect(utf8ByteLength("a中é🚀")).toBe(10);
  });
});
